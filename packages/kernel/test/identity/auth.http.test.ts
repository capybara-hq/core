import { randomUUID } from "node:crypto";
import {
  createFreshDatabase,
  startTestPostgres,
  startTestRedis,
  type TestContainer,
} from "@capybara-hq/testing";
import { Redis } from "ioredis";
import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { type KernelConfig, KernelConfigSchema } from "../../src/config/schema.js";
import { type KernelSchemaDb, kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { liveDelegation } from "../../src/devices/live-delegation.js";
import type { Account, AccountsService } from "../../src/identity/accounts.js";
import { SessionService } from "../../src/identity/sessions.js";
import { KernelConfigService } from "../../src/infra/config/kernel-config.service.js";
import { GracefulShutdown } from "../../src/infra/lifecycle/graceful-shutdown.service.js";
import { credentialRedisKey } from "../../src/infra/throttler/credential-throttler.js";
import { NAMED_THROTTLERS } from "../../src/infra/throttler/named-throttlers.js";
import { createLogger } from "../../src/log.js";
import { liveConversationDirectories } from "../../src/sandbox/conversation-directories.js";
import { truncateTables } from "../helpers/db.js";
import { asUser, type CookieJar, cookieJar, setCookies } from "../helpers/http.js";
import { accountsFor, apiTokensFor } from "../helpers/identity.js";
import { seedOutsideConsent } from "../helpers/installed-evidence.js";
import { seedLoopbackProfile } from "../helpers/loopback-provider.js";
import { buildKernel, createOrg, startKernel, type TestKernel } from "../helpers/runs.js";

/** The Redis key of the per-IP login counter (the `login-ip` credential throttler). */
const loginIpKey = (ip: string) =>
  credentialRedisKey(NAMED_THROTTLERS.find((t) => t.name === "login-ip") as never, ip);

let pgc: TestContainer;
let rd: TestContainer;
let k: TestKernel;
let raw: ReturnType<typeof createDb>;
let db: KernelSchemaDb;
let redis: Redis;
let accounts: AccountsService;
let alice: Account;
let admin: Account;

const PW = "correct horse battery";
const masterKey = Buffer.alloc(32, 7).toString("base64");

const cfg = (http: Record<string, unknown> = {}): KernelConfig =>
  KernelConfigSchema.parse({
    db: { url: pgc.url, poolMax: 5 },
    redis: { url: rd.url },
    masterKey,
    marketplaces: { official: { enabled: false } },
    http: { port: 0, ...http },
  });

beforeAll(async () => {
  [pgc, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
  k = await startKernel(cfg(), { env: {}, logger: createLogger("error", { write: () => {} }) });
  raw = createDb(pgc.url, 5);
  db = kernelDb(raw);
  redis = new Redis(rd.url);
  accounts = accountsFor(db);
});
afterAll(async () => {
  await k?.close();
  redis?.disconnect();
  await raw?.destroy();
  await Promise.all([pgc?.stop(), rd?.stop()]);
});
beforeEach(async () => {
  await truncateTables(raw, "capybara.accounts");
  await redis.flushdb();
  admin = await accounts.createLocal({
    login: "admin",
    password: PW,
    displayName: "Admin",
    superAdmin: true,
  });
  alice = await accounts.createLocal({ login: "alice", password: PW, displayName: "Alice" });
});

const errCode = (res: { json(): unknown }) =>
  (res.json() as { error?: { code?: string } }).error?.code;

async function login(jar: CookieJar, loginName = "alice", password = PW) {
  return asUser(
    k.http,
    jar,
  )({
    method: "POST",
    url: "/api/v1/auth/login",
    payload: { login: loginName, password },
  });
}

describe("Browser session step-up", () => {
  it("requires fresh authentication for PAT creation and refresh preserves the old timestamp", async () => {
    const jar = cookieJar();
    expect((await login(jar)).statusCode).toBe(200);
    const request = asUser(k.http, jar);
    const issue = () =>
      request({ method: "POST", url: "/api/v1/me/tokens", payload: { name: "Deployment" } });
    const before = await db
      .updateTable("sessions")
      .set({ authenticated_at: sql<Date>`now() - interval '10 minutes'` })
      .where("account_id", "=", alice.id)
      .returning(["id", "authenticated_at"])
      .executeTakeFirstOrThrow();
    const stale = await issue();
    expect(stale.statusCode).toBe(403);
    expect(stale.json().error).toMatchObject({
      code: "auth.reauth_required",
      details: [{ methods: ["password"] }],
    });

    expect((await request({ method: "POST", url: "/api/v1/auth/refresh" })).statusCode).toBe(200);
    const refreshed = await db
      .selectFrom("sessions")
      .select("authenticated_at")
      .where("id", "=", before.id)
      .executeTakeFirstOrThrow();
    expect(refreshed.authenticated_at).toEqual(before.authenticated_at);
    expect(errCode(await issue())).toBe("auth.reauth_required");

    const reauth = (password: string, csrf = true) =>
      request({ method: "POST", url: "/api/v1/auth/reauth", payload: { password }, csrf });
    expect(errCode(await reauth(PW, false))).toBe("auth.csrf");
    expect(errCode(await reauth("wrong password"))).toBe("auth.invalid_credentials");
    expect(errCode(await issue())).toBe("auth.reauth_required");

    expect((await login(cookieJar())).statusCode).toBe(200);
    const sibling = await db
      .selectFrom("sessions")
      .select(["id", "authenticated_at"])
      .where("account_id", "=", alice.id)
      .where("id", "!=", before.id)
      .executeTakeFirstOrThrow();
    const proof = await reauth(PW);
    expect(proof.statusCode, proof.body).toBe(200);
    expect(setCookies(proof)).toEqual([]);
    const after = await db
      .selectFrom("sessions")
      .select(["id", "authenticated_at"])
      .where("id", "=", before.id)
      .executeTakeFirstOrThrow();
    expect(after.id).toBe(before.id);
    expect(after.authenticated_at.getTime()).toBeGreaterThan(before.authenticated_at.getTime());
    const same = await db
      .selectFrom("sessions")
      .select("authenticated_at")
      .where("id", "=", sibling.id)
      .executeTakeFirstOrThrow();
    expect(same.authenticated_at).toEqual(sibling.authenticated_at);
    const issued = await issue();
    expect(issued.statusCode).toBe(201);
    const token = issued.json().token;
    const pat = await k.http.inject({
      method: "POST",
      url: "/api/v1/auth/reauth",
      payload: { password: PW },
      headers: { authorization: `Bearer ${token}`, "x-capybara-csrf": "1" },
    });
    expect(errCode(pat)).toBe("auth.session_required");
    const events = await db
      .selectFrom("audit_events")
      .select("detail")
      .where("actor_account_id", "=", alice.id)
      .where("action", "=", "account.reauthenticated")
      .execute();
    expect(events).toEqual(
      expect.arrayContaining([
        { detail: { method: "password", succeeded: false } },
        { detail: { method: "password", succeeded: true } },
      ]),
    );
    expect(events).toHaveLength(2);
  });

  it("limits password attempts without auditing the rate-limited requests", async () => {
    const jar = cookieJar();
    expect((await login(jar)).statusCode).toBe(200);
    const request = asUser(k.http, jar);
    const reauth = (password: string) =>
      request({ method: "POST", url: "/api/v1/auth/reauth", payload: { password } });
    expect(errCode(await reauth("wrong"))).toBe("auth.invalid_credentials");
    expect((await reauth(PW)).statusCode).toBe(200);

    for (let i = 0; i < 10; i++) {
      expect(errCode(await reauth("wrong"))).toBe("auth.invalid_credentials");
    }
    const limited = await reauth(PW);
    expect(limited.statusCode).toBe(429);
    expect(errCode(limited)).toBe("auth.rate_limited");
    expect(Number(limited.headers["retry-after"])).toBeGreaterThan(0);
    const events = await db
      .selectFrom("audit_events")
      .select("detail")
      .where("actor_account_id", "=", alice.id)
      .where("action", "=", "account.reauthenticated")
      .execute();
    expect(events).toHaveLength(12);
    expect(
      events.filter(({ detail }) => (detail as { succeeded: boolean }).succeeded),
    ).toHaveLength(1);
  });

  it("uses the updated authentication age limit without restarting", async () => {
    const jar = cookieJar();
    expect((await login(jar)).statusCode).toBe(200);
    const config = k.app.get(KernelConfigService);
    const before = config.get();
    const request = asUser(k.http, jar);
    const issue = () =>
      request({
        method: "POST",
        url: "/api/v1/me/tokens",
        payload: { name: "After config change" },
      });
    await db
      .updateTable("sessions")
      .set({ authenticated_at: sql<Date>`now() - interval '2 minutes'` })
      .where("account_id", "=", alice.id)
      .execute();
    expect((await issue()).statusCode).toBe(201);
    try {
      await config.apply({ ...before, auth: { ...before.auth, stepUpMaxAgeSeconds: 60 } });
      expect(errCode(await issue())).toBe("auth.reauth_required");
    } finally {
      await config.apply(before);
    }
  });
});

describe("POST /api/v1/auth/login", () => {
  it("成功：200，设 cap_at 与 cap_rt；无 Domain；cap_rt Path=/ and SameSite=Lax; both HttpOnly", async () => {
    const jar = cookieJar();
    const res = await login(jar);
    expect(res.statusCode).toBe(200);
    expect((res.json() as { account: Account }).account.id).toBe(alice.id);
    const cs = setCookies(res);
    const at = cs.find((c) => c.name === "cap_at");
    const rt = cs.find((c) => c.name === "cap_rt" && c.attrs.path === "/");
    expect(at).toBeDefined();
    expect(rt).toBeDefined();
    for (const c of [at, rt]) {
      expect(c?.raw).not.toMatch(/domain=/i);
      expect(c?.attrs.httponly).toBe(true);
      expect(c?.attrs.secure).toBe(true);
    }
    expect(at?.attrs.path).toBe("/");
    expect(String(at?.attrs.samesite).toLowerCase()).toBe("lax");
    expect(at?.attrs["max-age"]).toBe("900");
    expect(rt?.attrs.path).toBe("/");
    // the cap_rt of earlier builds (Path=/api/v1/auth) is cleared, never read
    const old = cs.find((c) => c.name === "cap_rt" && c.attrs.path === "/api/v1/auth");
    expect(old?.value).toBe("");
    expect(rt?.value).not.toBe("");
    expect(String(rt?.attrs.samesite).toLowerCase()).toBe("lax");
    expect(rt?.attrs["max-age"]).toBe(String(30 * 86400));
  });

  it("缺 X-Capybara-Csrf → 403 auth.csrf", async () => {
    const res = await asUser(
      k.http,
      cookieJar(),
    )({
      method: "POST",
      url: "/api/v1/auth/login",
      payload: { login: "alice", password: PW },
      csrf: false,
    });
    expect(res.statusCode).toBe(403);
    expect(errCode(res)).toBe("auth.csrf");
  });

  it("错密码与不存在的登录名 → 都是 401 auth.invalid_credentials，响应体逐字节相同", async () => {
    const a = await login(cookieJar(), "alice", "wrong password!!");
    const b = await login(cookieJar(), "nobody", "wrong password!!");
    expect(a.statusCode).toBe(401);
    expect(b.statusCode).toBe(401);
    expect(errCode(a)).toBe("auth.invalid_credentials");
    expect(a.body).toBe(b.body);
    expect(setCookies(a)).toEqual([]);
  });

  it("第 11 次失败登录 → 429 auth.rate_limited 带 Retry-After；此时正确密码也 429", async () => {
    for (let i = 0; i < 10; i++) {
      expect((await login(cookieJar(), "alice", "wrong password!!")).statusCode).toBe(401);
    }
    const r = await login(cookieJar(), "alice", "wrong password!!");
    expect(r.statusCode).toBe(429);
    expect(errCode(r)).toBe("auth.rate_limited");
    const retry = Number(r.headers["retry-after"]);
    expect(retry).toBeGreaterThan(0);
    expect(retry).toBeLessThanOrEqual(900);
    const ok = await login(cookieJar(), "alice", PW);
    expect(ok.statusCode).toBe(429);
    expect(errCode(ok)).toBe("auth.rate_limited");
  });

  it("并发 30 次错密码登录同一账号：至多 10 次到达密码校验，至少 20 次 429", async () => {
    const rs = await Promise.all(
      Array.from({ length: 30 }, () => login(cookieJar(), "alice", "wrong password!!")),
    );
    const codes = rs.map((r) => r.statusCode);
    expect(codes.filter((c) => c === 401).length).toBeLessThanOrEqual(10);
    expect(codes.filter((c) => c === 429).length).toBeGreaterThanOrEqual(20);
    expect(codes.every((c) => c === 401 || c === 429)).toBe(true);
  });

  // Each attempt runs scrypt (a dummy one for an unknown login), serially: some 60 of them take
  // about 3 s alone and more in a loaded run, so this test gets a budget sized to that work.
  it("成功登录不消耗 IP 额度：同一 IP 连续 60 次成功登录都 200", async () => {
    for (let i = 0; i < 60; i++) {
      expect((await login(cookieJar(), i % 2 ? "alice" : "admin")).statusCode).toBe(200);
    }
  });

  it("成功登录清掉该登录名的失败计数", async () => {
    for (let i = 0; i < 9; i++) await login(cookieJar(), "alice", "wrong password!!");
    expect((await login(cookieJar())).statusCode).toBe(200);
    for (let i = 0; i < 9; i++) await login(cookieJar(), "alice", "wrong password!!");
    expect((await login(cookieJar())).statusCode).toBe(200);
  });

  it("停用账号 + 正确密码 → auth.account_disabled", async () => {
    // 直接改库里的状态（不经停用流程吊销凭据），只验证每请求实时读账号状态
    await db
      .updateTable("accounts")
      .set({ status: "disabled" })
      .where("id", "=", alice.id)
      .execute();
    const res = await login(cookieJar());
    expect(res.statusCode).toBe(403);
    expect(errCode(res)).toBe("auth.account_disabled");
  });

  it("校验失败：body { login: 1 } → 400 validation_failed，details[0].path === 'login'", async () => {
    const res = await asUser(
      k.http,
      cookieJar(),
    )({
      method: "POST",
      url: "/api/v1/auth/login",
      payload: { login: 1 },
    });
    expect(res.statusCode).toBe(400);
    const body = res.json() as { error: { code: string; details: { path: string }[] } };
    expect(body.error.code).toBe("validation_failed");
    expect(body.error.details[0]?.path).toBe("login");
  });
});

describe("GET /api/v1/me 与 CSRF", () => {
  it("带 Cookie 200；不带 401 auth.required", async () => {
    const jar = cookieJar();
    await login(jar);
    const me = await asUser(k.http, jar)({ method: "GET", url: "/api/v1/me", csrf: false });
    expect(me.statusCode).toBe(200);
    expect(me.json()).toMatchObject({
      account: { id: alice.id, displayName: "Alice" },
      via: "session",
      currentOrgId: null,
    });
    const anon = await k.http.inject({ method: "GET", url: "/api/v1/me" });
    expect(anon.statusCode).toBe(401);
    expect(errCode(anon)).toBe("auth.required");
  });

  it("PUT /me/password 带 Cookie 不带 CSRF → 403 auth.csrf；Bearer PAT 不带 CSRF → 403 auth.session_required", async () => {
    const jar = cookieJar();
    await login(jar);
    const body = { currentPassword: PW, newPassword: "another long password" };
    const noCsrf = await asUser(
      k.http,
      jar,
    )({
      method: "PUT",
      url: "/api/v1/me/password",
      payload: body,
      csrf: false,
    });
    expect(noCsrf.statusCode).toBe(403);
    expect(errCode(noCsrf)).toBe("auth.csrf");

    const { token } = await apiTokensFor(db).createPersonal(alice.id, { name: "ci" });
    const pat = await k.http.inject({
      method: "PUT",
      url: "/api/v1/me/password",
      payload: body,
      headers: { authorization: `Bearer ${token}` },
    });
    expect(pat.statusCode).toBe(403);
    expect(errCode(pat)).toBe("auth.session_required");
    // 密码没被改
    expect(await accounts.authenticateLocal("alice", PW)).not.toBeNull();
  });

  it("Bearer PAT：GET /me 200（via: pat）；未知令牌 401；停用账号后 401/403 auth.account_disabled", async () => {
    const { token } = await apiTokensFor(db).createPersonal(alice.id, { name: "ci" });
    const me = await k.http.inject({
      method: "GET",
      url: "/api/v1/me",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(me.statusCode).toBe(200);
    expect(me.json()).toMatchObject({ account: { id: alice.id }, via: "pat", currentOrgId: null });
    const bad = await k.http.inject({
      method: "GET",
      url: "/api/v1/me",
      headers: { authorization: "Bearer cap_pat_nope" },
    });
    expect(bad.statusCode).toBe(401);
    expect(errCode(bad)).toBe("auth.required");
    // 直接改库里的状态（不经停用流程吊销凭据），只验证每请求实时读账号状态
    await db
      .updateTable("accounts")
      .set({ status: "disabled" })
      .where("id", "=", alice.id)
      .execute();
    const off = await k.http.inject({
      method: "GET",
      url: "/api/v1/me",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(errCode(off)).toBe("auth.account_disabled");
  });

  it("service 令牌访问要求 user 的路由 → 403 forbidden", async () => {
    const orgId = crypto.randomUUID();
    await db
      .insertInto("orgs")
      .values({ id: orgId, slug: "acme", name: "Acme", created_by: admin.id })
      .execute();
    const { token } = await apiTokensFor(db).createService(orgId, {
      name: "bot",
      role: "admin",
      createdBy: admin.id,
    });
    const res = await k.http.inject({
      method: "GET",
      url: "/api/v1/me",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.statusCode).toBe(403);
    expect(errCode(res)).toBe("forbidden");
  });
});

describe("refresh / logout / 改密码 / 停用", () => {
  it("refresh：带 cap_rt → 200 并换新 Cookie；旧 cap_rt 立即重放 → 401 auth.refresh_race", async () => {
    const jar = cookieJar();
    await login(jar);
    const old = jar.clone();
    const oldRt = jar.get("cap_rt");
    const res = await asUser(k.http, jar)({ method: "POST", url: "/api/v1/auth/refresh" });
    expect(res.statusCode).toBe(200);
    expect((res.json() as { account: Account }).account.id).toBe(alice.id);
    expect(jar.get("cap_rt")).toBeDefined();
    expect(jar.get("cap_rt")).not.toBe(oldRt);
    expect(
      setCookies(res)
        .map((c) => c.name)
        .sort(),
    ).toEqual(["cap_at", "cap_rt", "cap_rt"]);
    expect(
      setCookies(res)
        .filter((c) => c.name === "cap_rt")
        .map((c) => c.attrs.path)
        .sort(),
    ).toEqual(["/", "/api/v1/auth"]);
    const replay = await asUser(k.http, old)({ method: "POST", url: "/api/v1/auth/refresh" });
    expect(replay.statusCode).toBe(401);
    expect(errCode(replay)).toBe("auth.refresh_race");
    // 新 Cookie 仍可用
    expect((await asUser(k.http, jar)({ method: "GET", url: "/api/v1/me" })).statusCode).toBe(200);
  });

  it("refresh：没有 cap_rt 或无效 → 401 auth.refresh_invalid 并清 Cookie", async () => {
    const none = await asUser(k.http, cookieJar())({ method: "POST", url: "/api/v1/auth/refresh" });
    expect(none.statusCode).toBe(401);
    expect(errCode(none)).toBe("auth.refresh_invalid");
    const jar = cookieJar({ cap_rt: "cap_rt_bogus", cap_at: "x" });
    const bad = await asUser(k.http, jar)({ method: "POST", url: "/api/v1/auth/refresh" });
    expect(errCode(bad)).toBe("auth.refresh_invalid");
    expect(jar.header()).toBeUndefined();
  });

  it.each(["sign-out", "timeout"] as const)(
    "web session %s preserves the enrolled device, grant and directory",
    async (end) => {
      const jar = cookieJar();
      expect((await login(jar)).statusCode).toBe(200);
      const request = asUser(k.http, jar);
      const orgId = await createOrg(request);
      const deviceId = randomUUID(),
        conversationId = randomUUID(),
        agentId = randomUUID(),
        directoryId = randomUUID();
      const who = { orgId, accountId: alice.id, deviceId, conversationId };
      await db
        .insertInto("devices")
        .values({
          id: deviceId,
          org_id: orgId,
          owner_account_id: alice.id,
          owner_kind: "personal",
          provider: "@session-test",
          name: "Laptop",
        })
        .execute();
      const enrollment = await seedOutsideConsent(db, who);
      await db
        .insertInto("agents")
        .values({
          id: agentId,
          org_id: orgId,
          owner_account_id: alice.id,
          visibility: "private",
          current_version: 1,
        })
        .execute();
      await db
        .insertInto("conversations")
        .values({
          id: conversationId,
          org_id: orgId,
          agent_id: agentId,
          account_id: alice.id,
          device_id: deviceId,
          source: "web",
          title: null,
          permission_profile: "approve-for-me",
        })
        .execute();
      await seedLoopbackProfile(db, who, enrollment);
      await db
        .insertInto("conversation_device_directories")
        .values({
          id: directoryId,
          org_id: orgId,
          root_conversation_id: conversationId,
          device_id: deviceId,
          path: "/extra",
          granted_by: alice.id,
          approval_id: null,
        })
        .execute();
      const target = { ...who, rootConversationId: conversationId };
      const grant = await liveDelegation(db, target);
      expect(grant).toMatchObject({ scope: enrollment });
      const old = asUser(k.http, jar.clone());
      const reset = vi.spyOn(k.app.get(SessionService), "revokeAllForAccount");
      try {
        if (end === "sign-out") {
          expect((await request({ method: "POST", url: "/api/v1/auth/logout" })).statusCode).toBe(
            204,
          );
        } else {
          await db
            .updateTable("sessions")
            .set({ expires_at: sql<Date>`now() - interval '1 minute'` })
            .where("account_id", "=", alice.id)
            .execute();
        }
        expect((await old({ method: "GET", url: "/api/v1/me" })).statusCode).toBe(401);
        expect((await old({ method: "POST", url: "/api/v1/auth/refresh" })).statusCode).toBe(401);
        expect(reset).not.toHaveBeenCalled();
        expect(await liveDelegation(db, target)).toEqual(grant);
        expect(await liveConversationDirectories(db, target)).toMatchObject([
          { id: directoryId, path: "/extra" },
        ]);
      } finally {
        reset.mockRestore();
      }
    },
  );

  it("logout 后用旧 cap_at GET /me → 401 auth.session_revoked；logout 总是清 Cookie、204", async () => {
    const jar = cookieJar();
    await login(jar);
    const old = jar.clone();
    const res = await asUser(k.http, jar)({ method: "POST", url: "/api/v1/auth/logout" });
    expect(res.statusCode).toBe(204);
    expect(jar.header()).toBeUndefined();
    const me = await asUser(k.http, old)({ method: "GET", url: "/api/v1/me" });
    expect(me.statusCode).toBe(401);
    expect(errCode(me)).toBe("auth.session_revoked");
    // 旧 refresh token 也已失效
    const rf = await asUser(k.http, old)({ method: "POST", url: "/api/v1/auth/refresh" });
    expect(rf.statusCode).toBe(401);
    // 再次登出（已吊销的 Cookie）、不带 Cookie 登出都 204
    expect(
      (await asUser(k.http, old)({ method: "POST", url: "/api/v1/auth/logout" })).statusCode,
    ).toBe(204);
    expect(
      (await asUser(k.http, cookieJar())({ method: "POST", url: "/api/v1/auth/logout" }))
        .statusCode,
    ).toBe(204);
  });

  it("Redis 被清空后，已登出 / 因改密码被吊销的会话的旧 cap_at 仍 401 auth.session_revoked（以 PG 为准）", async () => {
    const out = cookieJar();
    await login(out);
    const outOld = out.clone();
    expect(
      (await asUser(k.http, out)({ method: "POST", url: "/api/v1/auth/logout" })).statusCode,
    ).toBe(204);
    const cur = cookieJar();
    const other = cookieJar();
    await login(cur);
    await login(other);
    expect(
      (
        await asUser(
          k.http,
          cur,
        )({
          method: "PUT",
          url: "/api/v1/me/password",
          payload: { currentPassword: PW, newPassword: "another long password" },
        })
      ).statusCode,
    ).toBe(204);
    await redis.flushall();
    for (const jar of [outOld, other]) {
      const me = await asUser(k.http, jar)({ method: "GET", url: "/api/v1/me" });
      expect(me.statusCode).toBe(401);
      expect(errCode(me)).toBe("auth.session_revoked");
    }
    expect((await asUser(k.http, cur)({ method: "GET", url: "/api/v1/me" })).statusCode).toBe(200);
  });

  it("logout 只带 cap_rt 也吊销会话", async () => {
    const jar = cookieJar();
    await login(jar);
    const atOnly = cookieJar({ cap_at: jar.get("cap_at") as string });
    const rtOnly = cookieJar({ cap_rt: jar.get("cap_rt") as string });
    expect(
      (await asUser(k.http, rtOnly)({ method: "POST", url: "/api/v1/auth/logout" })).statusCode,
    ).toBe(204);
    const me = await asUser(k.http, atOnly)({ method: "GET", url: "/api/v1/me" });
    expect(errCode(me)).toBe("auth.session_revoked");
  });

  it("改密码：旧密码错 → 401 auth.invalid_credentials；成功后其他会话 401 auth.session_revoked，当前会话仍可用", async () => {
    const cur = cookieJar();
    const other = cookieJar();
    await login(cur);
    await login(other);
    const wrong = await asUser(
      k.http,
      cur,
    )({
      method: "PUT",
      url: "/api/v1/me/password",
      payload: { currentPassword: "wrong password!!", newPassword: "another long password" },
    });
    expect(wrong.statusCode).toBe(401);
    expect(errCode(wrong)).toBe("auth.invalid_credentials");
    const ok = await asUser(
      k.http,
      cur,
    )({
      method: "PUT",
      url: "/api/v1/me/password",
      payload: { currentPassword: PW, newPassword: "another long password" },
    });
    expect(ok.statusCode).toBe(204);
    const o = await asUser(k.http, other)({ method: "GET", url: "/api/v1/me" });
    expect(o.statusCode).toBe(401);
    expect(errCode(o)).toBe("auth.session_revoked");
    expect((await asUser(k.http, cur)({ method: "GET", url: "/api/v1/me" })).statusCode).toBe(200);
    expect((await login(cookieJar(), "alice", "another long password")).statusCode).toBe(200);
  });

  it("改密码：旧密码连续错 10 次后 → 429 auth.rate_limited（正确旧密码也被拒），按账号计数", async () => {
    const jar = cookieJar();
    await login(jar);
    const change = (currentPassword: string) =>
      asUser(
        k.http,
        jar,
      )({
        method: "PUT",
        url: "/api/v1/me/password",
        payload: { currentPassword, newPassword: "another long password" },
      });
    for (let i = 0; i < 10; i++) {
      expect(errCode(await change(`wrong password ${i}`))).toBe("auth.invalid_credentials");
    }
    const limited = await change(PW);
    expect(limited.statusCode).toBe(429);
    expect(errCode(limited)).toBe("auth.rate_limited");
    expect(Number(limited.headers["retry-after"])).toBeGreaterThan(0);
    // 另一个账号不受影响
    const bob = cookieJar();
    await login(bob, "admin");
    expect(
      (
        await asUser(
          k.http,
          bob,
        )({
          method: "PUT",
          url: "/api/v1/me/password",
          payload: { currentPassword: PW, newPassword: "another long password" },
        })
      ).statusCode,
    ).toBe(204);
  });

  it("改密码：新密码太短 → 400 validation_failed（path newPassword）", async () => {
    const jar = cookieJar();
    await login(jar);
    const res = await asUser(
      k.http,
      jar,
    )({
      method: "PUT",
      url: "/api/v1/me/password",
      payload: { currentPassword: PW, newPassword: "short" },
    });
    expect(res.statusCode).toBe(400);
    expect((res.json() as { error: { details: { path: string }[] } }).error.details[0]?.path).toBe(
      "newPassword",
    );
  });

  it("账号被停用后，未过期的 cap_at 立即被拒 auth.account_disabled（每请求实时读账号状态）", async () => {
    const jar = cookieJar();
    await login(jar);
    expect((await asUser(k.http, jar)({ method: "GET", url: "/api/v1/me" })).statusCode).toBe(200);
    // 直接改库里的状态（不经停用流程吊销凭据），只验证每请求实时读账号状态
    await db
      .updateTable("accounts")
      .set({ status: "disabled" })
      .where("id", "=", alice.id)
      .execute();
    const res = await asUser(k.http, jar)({ method: "GET", url: "/api/v1/me" });
    expect(res.statusCode).toBe(403);
    expect(errCode(res)).toBe("auth.account_disabled");
  });
});

describe("框架层错误的通用错误码", () => {
  it("请求体超过上限 → 413 payload_too_large；不支持的 Content-Type → 415 unsupported_media_type", async () => {
    const big = await k.http.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      headers: { "x-capybara-csrf": "1", "content-type": "application/json" },
      payload: JSON.stringify({ login: "alice", password: "x".repeat(2 * 1024 * 1024) }),
    });
    expect(big.statusCode).toBe(413);
    expect(errCode(big)).toBe("payload_too_large");
    const xml = await k.http.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      headers: { "x-capybara-csrf": "1", "content-type": "application/xml" },
      payload: "<login/>",
    });
    expect(xml.statusCode).toBe(415);
    expect(errCode(xml)).toBe("unsupported_media_type");
  });
});

describe("http.trustProxy：客户端 IP", () => {
  const quiet = { env: {}, logger: createLogger("error", { write: () => {} }) };
  const viaProxy = (password: string) => ({
    method: "POST" as const,
    url: "/api/v1/auth/login",
    payload: { login: "alice", password },
    remoteAddress: "127.0.0.1",
    headers: { "x-capybara-csrf": "1", "x-forwarded-for": "1.1.1.1, 2.2.2.2" },
  });

  /** 用给定 trustProxy 起一个内核，从 127.0.0.1 带 X-Forwarded-For 登录，返回会话记录的 ip。 */
  async function sessionIp(trustProxy: unknown): Promise<string | null> {
    const kk = await buildKernel(cfg({ trustProxy }), quiet);
    try {
      await kk.start();
      expect((await kk.http.inject(viaProxy(PW))).statusCode).toBe(200);
      const row = await db
        .selectFrom("sessions")
        .select("ip")
        .where("account_id", "=", alice.id)
        .executeTakeFirstOrThrow();
      await db.deleteFrom("sessions").execute();
      return row.ip;
    } finally {
      await kk.close();
    }
  }

  it("跳数 1 → 取最近一跳代理报告的 2.2.2.2；受信代理 CIDR 同理；false → socket 地址", async () => {
    expect(await sessionIp(1)).toBe("2.2.2.2");
    expect(await sessionIp(["127.0.0.0/8"])).toBe("2.2.2.2");
    expect(await sessionIp(false)).toBe("127.0.0.1");
  });

  it("失败登录的 IP 限流键同样按解析出的客户端 IP", async () => {
    const kk = await buildKernel(cfg({ trustProxy: 1 }), quiet);
    try {
      await kk.start();
      await kk.http.inject(viaProxy("wrong password!!"));
      expect(await redis.exists(loginIpKey("2.2.2.2"))).toBe(1);
      expect(await redis.exists(loginIpKey("127.0.0.1"))).toBe(0);
      expect(await redis.exists(loginIpKey("1.1.1.1"))).toBe(0);
    } finally {
      await kk.close();
    }
  });
});

describe("M2 收尾：登录限流按登录名 + IP、改密码吊销 PAT、守卫边界", () => {
  const loginFrom = (remoteAddress: string, loginName: string, password: string) =>
    k.http.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      payload: { login: loginName, password },
      remoteAddress,
      headers: { "x-capybara-csrf": "1" },
    });

  it("R25：攻击者 IP 把 admin 打到 10 次失败后，admin 从另一个 IP 用正确密码仍能登录", async () => {
    for (let i = 0; i < 10; i++) {
      expect((await loginFrom("203.0.113.7", "admin", "wrong password!!")).statusCode).toBe(401);
    }
    expect((await loginFrom("203.0.113.7", "admin", PW)).statusCode).toBe(429);
    const ok = await loginFrom("198.51.100.20", "admin", PW);
    expect(ok.statusCode).toBe(200);
    expect((ok.json() as { account: Account }).account.id).toBe(admin.id);
  });

  it("停用账号用正确密码登录 → 403 auth.account_disabled，且退还占用的登录额度（不计为失败尝试）", async () => {
    await db
      .updateTable("accounts")
      .set({ status: "disabled" })
      .where("id", "=", alice.id)
      .execute();
    for (let i = 0; i < 12; i++) {
      const r = await loginFrom("198.51.100.30", "alice", PW);
      expect(r.statusCode).toBe(403);
      expect(errCode(r)).toBe("auth.account_disabled");
    }
    expect(await redis.keys("throttler:{cred:login}:login:*")).toEqual([]);
    expect(await redis.keys("throttler:{cred:login}:login-account:*")).toEqual([]);
    expect(await redis.exists(loginIpKey("198.51.100.30"))).toBe(0);
    // 错误密码仍照常计数
    expect((await loginFrom("198.51.100.30", "alice", "wrong password!!")).statusCode).toBe(401);
    expect(await redis.get(loginIpKey("198.51.100.30"))).toBe("1");
  });

  it("R25：攻击者从一个 IP 对 admin 连错 150 次，admin 从另一个 IP 用正确密码仍能登录", async () => {
    for (let i = 0; i < 150; i++) {
      const r = await loginFrom("203.0.113.8", "admin", "wrong password!!");
      expect([401, 429]).toContain(r.statusCode);
    }
    const ok = await loginFrom("198.51.100.21", "admin", PW);
    expect(ok.statusCode).toBe(200);
  });

  it("login 为 257 字符 → 400 validation_failed", async () => {
    const res = await login(cookieJar(), "a".repeat(257), PW);
    expect(res.statusCode).toBe(400);
    expect(errCode(res)).toBe("validation_failed");
  });

  it("R24：改密码后，该账号的个人访问令牌 401 auth.required", async () => {
    const { token } = await apiTokensFor(db).createPersonal(alice.id, { name: "ci" });
    const bearer = { authorization: `Bearer ${token}` };
    const before = await k.http.inject({ method: "GET", url: "/api/v1/me", headers: bearer });
    expect(before.statusCode).toBe(200);
    const jar = cookieJar();
    await login(jar);
    const res = await asUser(
      k.http,
      jar,
    )({
      method: "PUT",
      url: "/api/v1/me/password",
      payload: { currentPassword: PW, newPassword: "another long password" },
    });
    expect(res.statusCode).toBe(204);
    const after = await k.http.inject({ method: "GET", url: "/api/v1/me", headers: bearer });
    expect(after.statusCode).toBe(401);
    expect(errCode(after)).toBe("auth.required");
  });

  it("R24：改密码时 Redis 吊销标记写入失败 → PAT 与其他会话照样失效（PG 同一事务）", async () => {
    // 受限的 Redis 用户：可读写限流键，吊销标记键只读（写入即 NOPERM），模拟 Redis 标记写入失败
    await redis.call(
      "ACL",
      "SETUSER",
      "limited",
      "reset",
      "on",
      ">limited-pw",
      "+@all",
      "&*",
      // the credential throttlers' counters (CredentialThrottler)
      "~throttler:*",
      "%R~capk:revoked-sid:*",
    );
    const url = new URL(rd.url);
    url.username = "limited";
    url.password = "limited-pw";
    const kk = await buildKernel(
      KernelConfigSchema.parse({
        db: { url: pgc.url, poolMax: 3 },
        redis: { url: url.toString() },
        masterKey,
        marketplaces: { official: { enabled: false } },
        http: { port: 0 },
      }),
      { env: {}, logger: createLogger("error", { write: () => {} }) },
    );
    try {
      await kk.start();
      const { token } = await apiTokensFor(db).createPersonal(alice.id, { name: "ci" });
      const cur = cookieJar();
      const other = cookieJar();
      for (const jar of [cur, other]) {
        const r = await asUser(
          kk.http,
          jar,
        )({ method: "POST", url: "/api/v1/auth/login", payload: { login: "alice", password: PW } });
        expect(r.statusCode).toBe(200);
      }
      // 前提：吊销标记确实写不进去
      const limited = new Redis(url.toString());
      try {
        await expect(limited.set("capk:revoked-sid:probe", "1", "EX", 10)).rejects.toThrow(
          /NOPERM/,
        );
      } finally {
        limited.disconnect();
      }
      const res = await asUser(
        kk.http,
        cur,
      )({
        method: "PUT",
        url: "/api/v1/me/password",
        payload: { currentPassword: PW, newPassword: "another long password" },
      });
      expect(res.statusCode).toBe(204);
      const pat = await kk.http.inject({
        method: "GET",
        url: "/api/v1/me",
        headers: { authorization: `Bearer ${token}` },
      });
      expect(pat.statusCode).toBe(401);
      expect(errCode(pat)).toBe("auth.required");
      const o = await asUser(kk.http, other)({ method: "GET", url: "/api/v1/me" });
      expect(errCode(o)).toBe("auth.session_revoked");
      expect((await asUser(kk.http, cur)({ method: "GET", url: "/api/v1/me" })).statusCode).toBe(
        200,
      );
      expect(await accounts.authenticateLocal("alice", "another long password")).not.toBeNull();
    } finally {
      await kk.close();
      await redis.call("ACL", "DELUSER", "limited");
    }
  });

  // Each attempt runs scrypt (a dummy one for an unknown login), serially: some 60 of them take
  // about 3 s alone and more in a loaded run, so this test gets a budget sized to that work.
  it("改密码失败 11 次 → 429，但同 IP 的登录不受影响", async () => {
    const jar = cookieJar();
    await login(jar);
    const change = (currentPassword: string) =>
      asUser(
        k.http,
        jar,
      )({
        method: "PUT",
        url: "/api/v1/me/password",
        payload: { currentPassword, newPassword: "another long password" },
      });
    for (let i = 0; i < 10; i++) {
      expect(errCode(await change(`wrong password ${i}`))).toBe("auth.invalid_credentials");
    }
    const limited = await change("wrong password x");
    expect(limited.statusCode).toBe(429);
    expect(errCode(limited)).toBe("auth.rate_limited");
    // 改密码的计数不占登录额度：同 IP 仍有完整的 50 次失败登录额度（上面那次成功登录已退还）
    for (let i = 0; i < 50; i++) {
      expect((await login(cookieJar(), `nobody${i}`, "wrong password!!")).statusCode).toBe(401);
    }
    expect((await login(cookieJar(), "nobody-x", "wrong password!!")).statusCode).toBe(429);
  });

  it("Bearer takes precedence over a cookie without borrowing its session or requiring CSRF", async () => {
    const { token } = await apiTokensFor(db).createPersonal(alice.id, { name: "ci" });
    const jar = cookieJar();
    await login(jar, "admin");
    const cookie = jar.header() as string;
    const me = await k.http.inject({
      method: "GET",
      url: "/api/v1/me",
      headers: { cookie, authorization: `Bearer ${token}` },
    });
    expect(me.statusCode).toBe(200);
    expect(me.json()).toMatchObject({ account: { id: alice.id }, via: "pat" });
    const preferences = await k.http.inject({
      method: "PUT",
      url: "/api/v1/me/preferences",
      payload: { timeZone: "Asia/Shanghai" },
      headers: { cookie, authorization: `Bearer ${token}` },
    });
    expect(preferences.statusCode, preferences.body).toBe(200);
    expect(preferences.json()).toMatchObject({ timeZone: "Asia/Shanghai" });
    const created = await k.http.inject({
      method: "POST",
      url: "/api/v1/orgs",
      payload: { name: "Bearer Org", slug: "bearer-org" },
      headers: { cookie, authorization: `Bearer ${token}` },
    });
    expect(created.statusCode).toBe(403);
    expect(errCode(created)).toBe("auth.session_required");
    const row = await db
      .selectFrom("orgs")
      .select("created_by")
      .where("slug", "=", "bearer-org")
      .executeTakeFirst();
    expect(row).toBeUndefined();
  });

  it("clearing cookies uses the right Paths (cap_at on /, cap_rt on / and the old /api/v1/auth)", async () => {
    const jar = cookieJar();
    await login(jar);
    const res = await asUser(k.http, jar)({ method: "POST", url: "/api/v1/auth/logout" });
    const cs = setCookies(res);
    const at = cs.find((c) => c.name === "cap_at");
    const rts = cs.filter((c) => c.name === "cap_rt");
    expect(at?.value).toBe("");
    expect(at?.attrs.path).toBe("/");
    expect(rts.map((c) => c.attrs.path).sort()).toEqual(["/", "/api/v1/auth"]);
    expect(rts.every((c) => c.value === "")).toBe(true);
  });

  const rawRefresh = (cookie: string) =>
    k.http.inject({
      method: "POST",
      url: "/api/v1/auth/refresh",
      headers: { cookie, "x-capybara-csrf": "1" },
    });

  it("refresh：单独重放过了宽限期的旧 cap_rt → 401 并吊销会话", async () => {
    const jar = cookieJar();
    await login(jar);
    const stale = jar.get("cap_rt") as string;
    await asUser(k.http, jar)({ method: "POST", url: "/api/v1/auth/refresh" });
    await sql`UPDATE capybara.sessions SET rotated_at = now() - interval '5 minutes'`.execute(raw);
    const res = await rawRefresh(`cap_rt=${stale}`);
    expect(res.statusCode).toBe(401);
    expect(errCode(res)).toBe("auth.refresh_invalid");
    const row = await db
      .selectFrom("sessions")
      .select("revoked_at")
      .where("account_id", "=", alice.id)
      .executeTakeFirstOrThrow();
    expect(row.revoked_at).not.toBeNull();
  });

  it("fails closed on a public route when session lookup fails and stops on database loss", async () => {
    const fixture = await createFreshDatabase(pgc.url);
    const kk = await buildKernel(
      KernelConfigSchema.parse({
        db: { url: fixture.url, poolMax: 2 },
        redis: { url: rd.url },
        masterKey,
        marketplaces: { official: { enabled: false } },
        http: { port: 0 },
      }),
      { env: {}, logger: createLogger("error", { write: () => {} }) },
    );
    const brk = createDb(fixture.url, 1);
    try {
      await kk.start();
      await accountsFor(kernelDb(brk)).createLocal({
        login: "bob",
        password: PW,
        displayName: "Bob",
      });
      const jar = cookieJar();
      const res = await asUser(
        kk.http,
        jar,
      )({ method: "POST", url: "/api/v1/auth/login", payload: { login: "bob", password: PW } });
      expect(res.statusCode).toBe(200);
      const cookie = jar.header() as string;
      const up = await kk.http.inject({ method: "GET", url: "/healthz", headers: { cookie } });
      expect(up.statusCode).toBe(200);
      // Break session lookup without racing the profile heartbeat on the same database.
      await sql`ALTER TABLE capybara.sessions RENAME TO sessions_unavailable`.execute(brk);
      const down = await kk.http.inject({ method: "GET", url: "/healthz", headers: { cookie } });
      expect(down.statusCode).toBe(500);
      expect((await kk.http.inject({ method: "GET", url: "/healthz" })).statusCode).toBe(200);

      // A full outage also prevents lease renewal and must close the HTTP server.
      const closed = new Promise<void>((resolve) => {
        kk.app.get(GracefulShutdown).closeLast(async () => resolve());
      });
      await brk.destroy();
      await fixture.drop();
      await closed;
      expect(kk.port).toBeUndefined();
    } finally {
      await kk.close();
      await brk.destroy().catch(() => {});
      await fixture.drop();
    }
  });
});
