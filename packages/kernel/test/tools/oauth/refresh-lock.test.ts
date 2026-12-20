import { createHash, randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { ToolError } from "@capybara-hq/plugin-sdk";
import {
  type FakeOAuthServer,
  startFakeOAuthServer,
  startTestPostgres,
  startTestRedis,
  type TestContainer,
} from "@capybara-hq/testing";
import { Redis } from "ioredis";
import type { Kysely } from "kysely";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { KernelConfigSchema } from "../../../src/config/schema.js";
import { createKeyring } from "../../../src/ctx/secrets.js";
import { kernelDb } from "../../../src/db/kernel-schema.js";
import { migrate } from "../../../src/db/migrator.js";
import { createDb } from "../../../src/db/pool.js";
import { withOrgScope } from "../../../src/infra/database/org-scope.js";
import { withTransactionFence } from "../../../src/infra/database/transaction-host.js";
import { LockService } from "../../../src/infra/lock/lock.service.js";
import { createLogger } from "../../../src/log.js";
import { ExecutionRevoked } from "../../../src/runtime/run-execution.js";
import {
  type ConnectorAuth,
  CredentialMissing,
  type Credentials,
} from "../../../src/tools/credentials.js";
import { oauthAudience } from "../../../src/tools/oauth/delegated-use.js";
import { type OAuthClientRecord, OAuthRefreshCooldown } from "../../../src/tools/oauth/tokens.js";
import {
  seedCredentialActors,
  seedCredentialConnector,
  testGitAudience,
  testGitUse,
} from "../../helpers/personal-credentials.js";
import { gate } from "../../helpers/runs.js";
import { credentialsFor } from "../../helpers/tools.js";

/**
 * Task 15 Review 重点：两个「副本」（各自的 PG 连接池、Redis 连接与 Credentials 实例，没有任何进程内共享）
 * 同时收到 401 → 只刷新一次（`capk:oauth-refresh:*` 分布式锁内进行，拿不到锁的等待后重读凭据）。
 * 授权服务器轮换 refresh token：并发刷新时第二次刷新会因旧 refresh token 作废而失败，从而被测试发现。
 */

let pgc: TestContainer;
let rdc: TestContainer;
// biome-ignore lint/suspicious/noExplicitAny: 测试库无表结构类型
const pools: Kysely<any>[] = [];
const redises: Redis[] = [];
let fixtures: ReturnType<typeof kernelDb>;
const ring = createKeyring(randomBytes(32), []);
const lines: string[] = [];
const stops: (() => Promise<void>)[] = [];

const ORG = "org_oauth_lock";
const ACCOUNT = "acct_1";
const AUTH: ConnectorAuth = {
  type: "oauth_code",
  ownership: "personal",
  discovery: "manual",
  authorizationUrl: "unused",
  tokenUrl: "unused",
  client: "manual",
};

beforeAll(async () => {
  [pgc, rdc] = await Promise.all([startTestPostgres(), startTestRedis({ shared: true })]);
  await migrate(pgc.url, {
    schema: "capybara",
    dir: fileURLToPath(new URL("../../../src/migrations", import.meta.url)),
  });
  const pool = createDb(pgc.url, 2);
  pools.push(pool);
  fixtures = kernelDb(pool);
  await seedCredentialActors(fixtures, ORG, [ACCOUNT, "acct_2"]);
});

afterEach(async () => {
  for (const s of stops.splice(0).reverse()) await s();
});

afterAll(async () => {
  for (const r of redises) r.disconnect();
  for (const p of pools) await p.destroy();
  await Promise.all([pgc?.stop(), rdc?.stop()]);
});

const config = KernelConfigSchema.parse({
  db: { url: "postgres://unused" },
  redis: { url: "redis://unused" },
  masterKey: Buffer.alloc(32, 7).toString("base64"),
  tools: { timeoutMs: 5_000, oauthAllowInsecureLoopback: true },
});

/** 一个「副本」：独立连接池、Redis 连接、logger 与 Credentials。 */
function replica(
  log = createLogger("info", { write: (l) => lines.push(l) }),
  beforeCommit?: () => Promise<void>,
): Credentials {
  const pool = createDb(pgc.url, 5);
  pools.push(pool);
  const redis = new Redis(rdc.url);
  redises.push(redis);
  const locks = new LockService(redis, log);
  if (beforeCommit) {
    const renew = locks.renew.bind(locks);
    vi.spyOn(locks, "renew").mockImplementationOnce(async (...args) => {
      await beforeCommit();
      return renew(...args);
    });
  }
  return credentialsFor(kernelDb(pool), ring, log, {
    config: () => config,
    locks,
    redis,
  });
}

const pub = { clientId: "pub-client" };

/** 走一遍授权码 + PKCE 拿到一组真实 token。 */
async function issueTokens(as: FakeOAuthServer) {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const url = new URL(`${as.issuer}/authorize`);
  url.search = new URLSearchParams({
    response_type: "code",
    client_id: pub.clientId,
    redirect_uri: "https://cb.example.com/cb",
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "s",
  }).toString();
  const res = await fetch(url, { redirect: "manual" });
  const code = new URL(res.headers.get("location") as string).searchParams.get("code") as string;
  const tok = await fetch(`${as.issuer}/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      code_verifier: verifier,
      client_id: pub.clientId,
      redirect_uri: "https://cb.example.com/cb",
    }),
  });
  return (await tok.json()) as { access_token: string; refresh_token: string; expires_in: number };
}

async function seed(creds: Credentials, as: FakeOAuthServer, connectorId: string) {
  const t = await issueTokens(as);
  await seedCredentialConnector(fixtures, ORG, connectorId, AUTH);
  const client: OAuthClientRecord = {
    clientId: pub.clientId,
    authMethod: "none",
    authorizationEndpoint: `${as.issuer}/authorize`,
    tokenEndpoint: `${as.issuer}/token`,
  };
  await creds.setOAuthClient(ORG, connectorId, client);
  await creds.setOAuthTokens(
    ORG,
    connectorId,
    { kind: "user", accountId: ACCOUNT },
    {
      access_token: t.access_token,
      refresh_token: t.refresh_token,
      expires_at: Date.now() + t.expires_in * 1000,
      token_type: "Bearer",
      audience: oauthAudience(testGitAudience, client),
    },
  );
  return t;
}

const injection = (creds: Credentials, id: string) =>
  withOrgScope(ORG, () => creds.injection(ORG, id, AUTH, ACCOUNT, testGitUse));
const unauthorized = (creds: Credentials, id: string, stale: { headers: Record<string, string> }) =>
  withOrgScope(ORG, () => creds.onUnauthorized(ORG, id, AUTH, ACCOUNT, stale, testGitUse));

const refreshes = (as: FakeOAuthServer) =>
  as.tokenRequests.filter((r) => r.grantType === "refresh_token");

describe("OAuth 刷新加锁（双副本）", () => {
  it.each(["invalid_client", "unauthorized_client"])(
    "keeps every member credential on %s and identifies the client settings",
    async (code) => {
      const as = await startFakeOAuthServer({
        clients: [{ ...pub, clientSecret: "correct-fixture-secret" }],
      });
      stops.push(() => as.stop());
      const id = `app_${code}`;
      const a = replica();
      const b = replica();
      await seedCredentialConnector(fixtures, ORG, id, AUTH);
      const client: OAuthClientRecord = {
        ...pub,
        clientSecret: "wrong-fixture-secret",
        authMethod: "client_secret_post",
        tokenEndpoint: `${as.issuer}/token`,
      };
      await a.setOAuthClient(ORG, id, client);
      if (code === "unauthorized_client") as.failTokenRequests(2, 400, { error: code });
      const accounts = [ACCOUNT, "acct_2"];
      for (const accountId of accounts) {
        await a.setOAuthTokens(
          ORG,
          id,
          { kind: "user", accountId },
          {
            access_token: `fixture-access-${accountId}`,
            refresh_token: `fixture-refresh-${accountId}`,
            expires_at: 0,
            token_type: "Bearer",
            audience: oauthAudience(testGitAudience, client),
          },
        );
      }
      for (const accountId of accounts) {
        const owner = { kind: "user" as const, accountId };
        const before = await b.oauthTokens(ORG, id, owner);
        const failure = await withOrgScope(ORG, () =>
          a.injection(ORG, id, AUTH, accountId, testGitUse),
        ).catch((e) => e);
        expect(await b.oauthTokens(ORG, id, owner)).toEqual(before);
        expect(failure).toBeInstanceOf(ToolError);
        expect(failure).toMatchObject({
          kind: "error",
          code: "oauth_client_misconfigured",
          message: expect.stringMatching(/connector.*client settings/i),
        });
        expect(failure.message).not.toContain(client.clientSecret);
      }
      expect(refreshes(as)).toHaveLength(2);
      if (code === "invalid_client")
        expect(refreshes(as).map((r) => r.error)).toEqual([code, code]);
    },
  );

  it.each(["disconnect", "disable", "replace", "connected"])(
    "checks the connection before caching an initial client grant after %s",
    async (change) => {
      const client = { clientId: "service", clientSecret: "fixture-client-secret" };
      const as = await startFakeOAuthServer({ clients: [client] });
      stops.push(() => as.stop());
      const id = `app_initial_${change}`;
      const auth: ConnectorAuth = {
        type: "oauth_client",
        ownership: "org",
        tokenUrl: `${as.issuer}/token`,
      };
      const b = replica();
      const app: OAuthClientRecord = {
        ...client,
        authMethod: "client_secret_post",
        tokenEndpoint: auth.tokenUrl,
      };
      await seedCredentialConnector(fixtures, ORG, id, auth);
      await b.setOAuthClient(ORG, id, app);
      const a = replica(undefined, async () => {
        if (change === "disconnect") await b.clearOAuthClient(ORG, id);
        if (change === "replace")
          await b.setOAuthClient(ORG, id, { ...app, clientId: "replacement" });
        if (change === "disable")
          await fixtures
            .updateTable("connectors")
            .set({ status: "disabled" })
            .where("org_id", "=", ORG)
            .where("id", "=", id)
            .execute();
      });
      const result = withOrgScope(ORG, () => a.injection(ORG, id, auth, ACCOUNT));
      if (change === "connected")
        await expect(result).resolves.toMatchObject({
          headers: { Authorization: expect.any(String) },
        });
      else await expect(result).rejects.toBeInstanceOf(CredentialMissing);
      expect(as.tokenRequests).toMatchObject([{ grantType: "client_credentials", status: 200 }]);
      expect(!!(await b.oauthTokens(ORG, id, { kind: "org" }))).toBe(change === "connected");
    },
  );

  it("stores a rotating refresh after the invoking run loses its claim", async () => {
    let current = true;
    const as = await startFakeOAuthServer({
      clients: [pub],
      beforeRefresh: () => {
        current = false;
      },
    });
    stops.push(() => as.stop());
    const a = replica();
    const id = "app_rotation_takeover";
    const t = await seed(a, as, id);
    await withTransactionFence(
      async () => {
        if (!current) throw new ExecutionRevoked();
      },
      () => unauthorized(a, id, { headers: { Authorization: `Bearer ${t.access_token}` } }),
    );
    expect(current).toBe(false);
    expect(refreshes(as).map((r) => r.status)).toEqual([200]);
    const stored = await replica().oauthTokens(ORG, id, { kind: "user", accountId: ACCOUNT });
    expect(stored?.refresh_token).toBeDefined();
    expect(stored?.refresh_token === t.refresh_token).toBe(false);
    expect(as.verify(stored?.access_token ?? "")).toBe(true);
  });

  it("refuses a late successful rotation over a replacement by a second replica", async () => {
    const started = gate();
    const release = gate();
    const as = await startFakeOAuthServer({
      clients: [pub],
      beforeRefresh: () => {
        started.open();
        return release.promise;
      },
    });
    stops.push(() => as.stop());
    const a = replica();
    const b = replica();
    const id = "app_stale_rotation";
    const t = await seed(a, as, id);
    const owner = { kind: "user" as const, accountId: ACCOUNT };
    const original = await b.oauthTokens(ORG, id, owner);
    if (!original) throw new Error("Expected the seeded credential");
    const fresh = await issueTokens(as);
    const pending = unauthorized(a, id, { headers: { Authorization: `Bearer ${t.access_token}` } });
    try {
      await Promise.race([started.promise, pending]);
      await b.setOAuthTokens(ORG, id, owner, {
        ...original,
        access_token: fresh.access_token,
        refresh_token: fresh.refresh_token,
      });
    } finally {
      release.open();
    }
    await pending;
    expect(refreshes(as).map((r) => r.status)).toEqual([200]);
    const saved = await b.oauthTokens(ORG, id, owner);
    expect(saved?.refresh_token === fresh.refresh_token).toBe(true);
    expect(saved?.access_token === fresh.access_token).toBe(true);
  });

  it("keeps a credential without a refresh token and asks to reconnect", async () => {
    const as = await startFakeOAuthServer({ clients: [pub] });
    stops.push(() => as.stop());
    const a = replica();
    const id = "app_no_refresh";
    const t = await seed(a, as, id);
    const owner = { kind: "user" as const, accountId: ACCOUNT };
    const rec = await a.oauthTokens(ORG, id, owner);
    if (!rec) throw new Error("Expected the seeded credential");
    delete rec.refresh_token;
    await a.setOAuthTokens(ORG, id, owner, rec);
    await expect(
      unauthorized(a, id, { headers: { Authorization: `Bearer ${t.access_token}` } }),
    ).rejects.toBeInstanceOf(CredentialMissing);
    expect(await a.status(ORG, id, AUTH, ACCOUNT)).toBe("connected");
    expect(refreshes(as)).toHaveLength(0);
  });

  it("两个副本同时收到 401（各 5 个并发请求）→ 只刷新一次，全部拿到同一个新 token", async () => {
    const as = await startFakeOAuthServer({ clients: [pub], tokenDelayMs: 300 });
    stops.push(() => as.stop());
    const [a, b] = [replica(), replica()];
    const t = await seed(a, as, "app_lock_1");
    as.revokeAccessTokens();
    const stale = { headers: { Authorization: `Bearer ${t.access_token}` } };

    const all = await Promise.all(
      Array.from({ length: 10 }, async (_, i) => {
        const c = i % 2 === 0 ? a : b;
        await unauthorized(c, "app_lock_1", stale);
        return injection(c, "app_lock_1");
      }),
    );
    expect(refreshes(as)).toHaveLength(1);
    expect(refreshes(as)[0]?.status).toBe(200);
    const tokens = new Set(all.map((inj) => inj.headers.Authorization));
    expect(tokens.size).toBe(1);
    const fresh = [...tokens][0] as string;
    expect(fresh).not.toBe(stale.headers.Authorization);
    expect(as.verify(fresh.slice("Bearer ".length))).toBe(true);
    // 锁已释放
    expect(await redises[0]?.keys("capk:oauth-refresh:*")).toEqual([]);

    // 已经过期的旧 token 再报 401（另一个请求迟到）：重读到的已是新 token，不再刷新
    await unauthorized(b, "app_lock_1", stale);
    expect(refreshes(as)).toHaveLength(1);
  });

  it("skips a forced refresh within 60 s of the last one, on any replica, and allows it after", async () => {
    const as = await startFakeOAuthServer({ clients: [pub] });
    stops.push(() => as.stop());
    const [a, b] = [replica(), replica()];
    const t = await seed(a, as, "app_lock_cool");
    // an operation's 401: the first forced refresh (a connected token has no refreshed_at)
    as.revokeAccessTokens();
    await unauthorized(a, "app_lock_cool", {
      headers: { Authorization: `Bearer ${t.access_token}` },
    });
    expect(refreshes(as)).toHaveLength(1);
    const fresh = (await injection(a, "app_lock_cool")).headers.Authorization as string;
    // the next operation, on the other replica, is refused with that fresh token too: no refresh,
    // an actionable error, and one warning without any token
    const mark = lines.length;
    const err = await unauthorized(b, "app_lock_cool", {
      headers: { Authorization: fresh },
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OAuthRefreshCooldown);
    expect((err as Error).message).toBe(
      "The app's credential was refreshed less than 60 s ago and was rejected again; reconnect the account if this persists.",
    );
    expect(refreshes(as)).toHaveLength(1);
    const warned = lines.slice(mark).filter((l) => l.includes("oauth refresh skipped"));
    expect(warned).toHaveLength(1);
    expect(warned[0]).not.toContain(fresh.slice("Bearer ".length));
    // the credential is kept: the token still stands for the next attempt
    expect((await injection(b, "app_lock_cool")).headers.Authorization).toBe(fresh);
    // past the cooldown a 401 refreshes again
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.now() + 61_000);
      await unauthorized(b, "app_lock_cool", { headers: { Authorization: fresh } });
      expect(refreshes(as)).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("clears a definitively rejected refresh exactly once and requires reconnect", async () => {
    const as = await startFakeOAuthServer({ clients: [pub] });
    stops.push(() => as.stop());
    const a = replica();
    const t = await seed(a, as, "app_lock_2");
    as.revokeRefreshTokens();
    const stale = { headers: { Authorization: `Bearer ${t.access_token}` } };
    const clear = vi.spyOn(a, "clear");
    const err = await withTransactionFence(
      async () => {
        throw new ExecutionRevoked();
      },
      () => unauthorized(a, "app_lock_2", stale),
    ).catch((e) => e);
    expect(err).toBeInstanceOf(CredentialMissing);
    expect((err as CredentialMissing).ownership).toBe("personal");
    expect(await a.status(ORG, "app_lock_2", AUTH, ACCOUNT)).toBe("missing");
    await expect(unauthorized(a, "app_lock_2", stale)).rejects.toBeInstanceOf(CredentialMissing);
    expect(clear).toHaveBeenCalledTimes(1);
  });

  it("429 / 408 / WAF 403 / 没有错误码的 400 / invalid_scope → 暂时不可用，凭据保留", async () => {
    const as = await startFakeOAuthServer({ clients: [pub] });
    stops.push(() => as.stop());
    const a = replica();
    const t = await seed(a, as, "app_lock_5");
    const stale = { headers: { Authorization: `Bearer ${t.access_token}` } };
    const cases: [number, unknown][] = [
      [429, { error: "slow_down" }],
      [408, {}],
      [403, { error: "invalid_grant" }],
      [400, "<html>bad gateway</html>"],
      [401, { error: "Not An OAuth Code!" }],
      [400, { error: "invalid_scope" }],
    ];
    for (const [status, body] of cases) {
      as.failTokenRequests(1, status, body);
      const err = await unauthorized(a, "app_lock_5", stale).catch((e) => e);
      expect(err, `${status} ${JSON.stringify(body)}`).toBeInstanceOf(ToolError);
      expect((err as ToolError).kind).toBe("unavailable");
      expect(await a.status(ORG, "app_lock_5", AUTH, ACCOUNT)).toBe("connected");
    }
    // 之后授权服务器恢复：照常刷新成功
    await unauthorized(a, "app_lock_5", stale);
    expect(refreshes(as).at(-1)?.status).toBe(200);
  });

  it("preserves a replacement token written by another refresher before an invalid grant", async () => {
    const started = gate();
    const release = gate();
    const as = await startFakeOAuthServer({
      clients: [pub],
      beforeRefresh: () => {
        started.open();
        return release.promise;
      },
    });
    stops.push(() => as.stop());
    const a = replica();
    const t = await seed(a, as, "app_lock_6");
    as.revokeRefreshTokens();
    const stale = { headers: { Authorization: `Bearer ${t.access_token}` } };
    const fresh = await issueTokens(as);
    const client = await a.oauthClient(ORG, "app_lock_6");
    if (!client) throw new Error("Expected the OAuth client");
    const pending = unauthorized(a, "app_lock_6", stale);
    try {
      await Promise.race([started.promise, pending]);
      await a.setOAuthTokens(
        ORG,
        "app_lock_6",
        { kind: "user", accountId: ACCOUNT },
        {
          access_token: fresh.access_token,
          refresh_token: fresh.refresh_token,
          expires_at: Date.now() + 3_600_000,
          token_type: "Bearer",
          audience: oauthAudience(testGitAudience, client),
        },
      );
    } finally {
      release.open();
    }
    await pending;
    expect(refreshes(as).map((r) => r.status)).toEqual([400]);
    const inj = await injection(a, "app_lock_6");
    expect(inj.headers.Authorization).toBe(`Bearer ${fresh.access_token}`);
  });

  it("授权服务器不可达 → 不可用错误（ToolError unavailable），凭据保留", async () => {
    const as = await startFakeOAuthServer({ clients: [pub] });
    const a = replica();
    const t = await seed(a, as, "app_lock_3");
    await as.stop();
    const stale = { headers: { Authorization: `Bearer ${t.access_token}` } };
    const err = await unauthorized(a, "app_lock_3", stale).catch((e) => e);
    expect(err).toBeInstanceOf(ToolError);
    expect((err as ToolError).kind).toBe("unavailable");
    expect(await a.status(ORG, "app_lock_3", AUTH, ACCOUNT)).toBe("connected");
  });

  it("调用前 60 秒内过期 → 先刷新；refresh token、新旧 access token 都登记日志打码", async () => {
    const as = await startFakeOAuthServer({ clients: [pub], accessTokenTtl: 30 });
    stops.push(() => as.stop());
    const own: string[] = [];
    const log = createLogger("info", { write: (l) => own.push(l) });
    const a = replica(log);
    const t = await seed(a, as, "app_lock_4");
    const inj = await injection(a, "app_lock_4");
    expect(refreshes(as)).toHaveLength(1);
    expect(inj.headers.Authorization).not.toBe(`Bearer ${t.access_token}`);
    log.warn("probe", { values: as.issuedSecrets() });
    const text = own.join("\n");
    for (const s of as.issuedSecrets()) expect(text.includes(s), s).toBe(false);
  });
});
