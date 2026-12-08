import { randomBytes, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { ConnectorAuthSchema } from "@capybara-hq/plugin-sdk";
import { startTestPostgres } from "@capybara-hq/testing";
import { type Kysely, sql } from "kysely";
import { afterAll, beforeAll, describe, expect, expectTypeOf, it } from "vitest";
import { createKeyring } from "../../src/ctx/secrets.js";
import { kernelDb } from "../../src/db/kernel-schema.js";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import { ApiError } from "../../src/errors.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { createLogger } from "../../src/log.js";
import { connectorReady, connectorSetup } from "../../src/tools/connector-setup.js";
import {
  type ConnectorAuth,
  CredentialMissing,
  type Credentials,
  type Ownership,
  type StaticAuth,
  type StaticSecret,
} from "../../src/tools/credentials.js";
import {
  seedCredentialActors,
  seedCredentialConnector,
  testGitUse,
} from "../helpers/personal-credentials.js";
import { credentialsFor } from "../helpers/tools.js";

let box: Awaited<ReturnType<typeof startTestPostgres>>;
// biome-ignore lint/suspicious/noExplicitAny: 测试库无表结构类型
let raw: Kysely<any>;
const lines: string[] = [];
const log = createLogger("info", { write: (l) => lines.push(l) });
let creds: Credentials;
const ring = createKeyring(randomBytes(32), []);

const ORG = "org_cred_1";
const APP = "app_1";
const TOKEN = "tok_abcdefghijklmnop";

beforeAll(async () => {
  box = await startTestPostgres();
  await migrate(box.url, {
    schema: "capybara",
    dir: fileURLToPath(new URL("../../src/migrations", import.meta.url)),
  });
  raw = createDb(box.url, 5);
  const db = kernelDb(raw);
  creds = credentialsFor(db, ring, log);
  await seedCredentialActors(db, ORG, ["u1", "u2", "u9"]);
  for (const id of ["app_p", "app_nothing", "app_c", "app_s2"]) {
    await seedCredentialConnector(db, ORG, id, { type: "bearer", ownership: "personal" });
  }
});
afterAll(async () => {
  await raw.destroy();
  await box.stop();
});

const personalInjection = (connectorId: string, accountId: string) =>
  withOrgScope(ORG, () =>
    creds.injection(
      ORG,
      connectorId,
      { type: "bearer", ownership: "personal" },
      accountId,
      testGitUse,
    ),
  );

const org = { kind: "org" } as const;
const user = (accountId: string) => ({ kind: "user", accountId }) as const;

describe("Credentials 静态认证注入", () => {
  it("bearer", async () => {
    await creds.setStatic(ORG, APP, { type: "bearer", ownership: "org" }, org, { token: TOKEN });
    expect(await creds.injection(ORG, APP, { type: "bearer", ownership: "org" }, "a1")).toEqual({
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
  });

  it("api_key：header 与 query", async () => {
    await creds.setStatic(ORG, "app_k", { type: "bearer", ownership: "org" }, org, {
      token: TOKEN,
    });
    expect(
      await creds.injection(
        ORG,
        "app_k",
        { type: "api_key", ownership: "org", in: "header", name: "X-Api-Key" },
        "a1",
      ),
    ).toEqual({ headers: { "X-Api-Key": TOKEN } });
    expect(
      await creds.injection(
        ORG,
        "app_k",
        { type: "api_key", ownership: "org", in: "query", name: "key" },
        "a1",
      ),
    ).toEqual({ headers: {}, query: { key: TOKEN } });
  });

  it("basic", async () => {
    await creds.setStatic(ORG, "app_b", { type: "basic", ownership: "org" }, org, {
      username: "alice",
      password: "pw-0123456789",
    });
    const inj = await creds.injection(ORG, "app_b", { type: "basic", ownership: "org" }, "a1");
    expect(inj.headers.Authorization).toBe(
      `Basic ${Buffer.from("alice:pw-0123456789").toString("base64")}`,
    );
  });

  it("headers：按配置的名字取值；缺名字视为缺凭据", async () => {
    await creds.setStatic(
      ORG,
      "app_h",
      { type: "headers", ownership: "org", names: ["X-A"] },
      org,
      { headers: { "X-A": "value-aaaaaaaaaaaa" } },
    );
    expect(
      await creds.injection(
        ORG,
        "app_h",
        { type: "headers", ownership: "org", names: ["X-A"] },
        "a1",
      ),
    ).toEqual({ headers: { "X-A": "value-aaaaaaaaaaaa" } });
    await expect(
      creds.injection(
        ORG,
        "app_h",
        { type: "headers", ownership: "org", names: ["X-A", "X-B"] },
        "a1",
      ),
    ).rejects.toBeInstanceOf(CredentialMissing);
  });

  it("none 不需要凭据", async () => {
    expect(await creds.injection(ORG, "app_none", { type: "none" }, "a1")).toEqual({ headers: {} });
  });

  it("个人凭据互相隔离，org 凭据不被个人连接器读取", async () => {
    const auth = { type: "bearer", ownership: "personal" } as const;
    await creds.setStatic(ORG, "app_p", auth, user("u1"), { token: "personal-token-u1-xxxx" });
    expect((await personalInjection("app_p", "u1")).headers.Authorization).toBe(
      "Bearer personal-token-u1-xxxx",
    );
    await expect(personalInjection("app_p", "u2")).rejects.toBeInstanceOf(CredentialMissing);
    expect(await creds.status(ORG, "app_p", auth, "u1")).toBe("connected");
    expect(await creds.status(ORG, "app_p", auth, "u2")).toBe("missing");
    // org 凭据存在也不能顶替个人
    await creds.setStatic(ORG, "app_p", { type: "bearer", ownership: "org" }, org, {
      token: "org-token-yyyyyyyyyy",
    });
    await expect(personalInjection("app_p", "u2")).rejects.toBeInstanceOf(CredentialMissing);
  });

  it("缺凭据抛 CredentialMissing：带 connectorId 与归属，不带值", async () => {
    const err = await personalInjection("app_nothing", "u9").catch((e) => e);
    expect(err).toBeInstanceOf(CredentialMissing);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.code).toBe("credential.missing");
    expect(err.connectorId).toBe("app_nothing");
    expect(err.ownership).toBe("personal");
    expect(err.message).toBe("No credential configured for connector app_nothing (personal)");
  });

  it("requires reconnecting a saved personal credential without a destination binding", async () => {
    const { createSecrets } = await import("../../src/ctx/secrets.js");
    const auth = { type: "bearer", ownership: "personal" } as const;
    await createSecrets(raw, ring, "kernel").set(
      ORG,
      "credentials:app:app_nothing:user:u1",
      JSON.stringify({ token: TOKEN }),
    );
    await expect(personalInjection("app_nothing", "u1")).rejects.toMatchObject({
      code: "credential.reconnect_required",
      reconnect: true,
    });

    await creds.setStatic(ORG, "app_nothing", auth, user("u1"), { token: TOKEN });
    expect(await personalInjection("app_nothing", "u1")).toEqual({
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
  });

  it("clear 之后缺失", async () => {
    await creds.setStatic(ORG, "app_c", { type: "bearer", ownership: "personal" }, user("u1"), {
      token: TOKEN,
    });
    await creds.clear(ORG, "app_c", user("u1"));
    expect(await creds.status(ORG, "app_c", { type: "bearer", ownership: "personal" }, "u1")).toBe(
      "missing",
    );
  });

  it("读出的值登记打码；密文落库、明文不落库", async () => {
    const token = "redact-me-token-123456";
    await creds.setStatic(ORG, "app_r", { type: "bearer", ownership: "org" }, org, { token });
    await creds.injection(ORG, "app_r", { type: "bearer", ownership: "org" }, "a1");
    lines.length = 0;
    log.info("outgoing", { header: `Bearer ${token}` });
    expect(lines.join("\n")).toContain("[REDACTED]");
    expect(lines.join("\n")).not.toContain(token);

    const row = await raw
      .withSchema("capybara")
      .selectFrom("secrets")
      .selectAll()
      .where("org_id", "=", ORG)
      .where("key", "=", "credentials:app:app_r:org")
      .executeTakeFirstOrThrow();
    expect(row.namespace).toBe("kernel");
    expect(Buffer.from(row.ciphertext).toString("utf8")).not.toContain(token);
  });

  it("status 按归属判定：个人连接器只看个人凭据，org 连接器只看 org 凭据", async () => {
    const personal = { type: "bearer", ownership: "personal" } as const;
    const orgAuth = { type: "bearer", ownership: "org" } as const;
    await creds.setStatic(ORG, "app_s1", orgAuth, org, { token: TOKEN });
    expect(await creds.status(ORG, "app_s1", personal, "u1")).toBe("missing");
    expect(await creds.status(ORG, "app_s1", orgAuth, "u1")).toBe("connected");
    await creds.setStatic(ORG, "app_s2", personal, user("u1"), { token: TOKEN });
    expect(await creds.status(ORG, "app_s2", orgAuth, "u1")).toBe("missing");
    expect(await creds.status(ORG, "app_s2", personal, "u1")).toBe("connected");
    expect(await creds.status(ORG, "app_s2", { type: "none" }, "u1")).toBe("connected");
  });

  it("setStatic 校验形状与归属，错误不回显值", async () => {
    const basic = { type: "basic", ownership: "org" } as const;
    const secret = "do-not-echo-0123456789";
    const e1 = await creds
      .setStatic(ORG, "app_v", basic, org, { username: secret } as never)
      .catch((e) => e);
    expect(e1).toBeInstanceOf(ApiError);
    expect(e1.code).toBe("validation_failed");
    expect(e1.details[0].path).toBe("password");
    expect(JSON.stringify([e1.message, e1.details])).not.toContain(secret);
    await expect(
      creds.setStatic(ORG, "app_v", { type: "bearer", ownership: "org" }, org, {
        username: "a",
        password: secret,
      } as never),
    ).rejects.toMatchObject({ code: "validation_failed" });
    await expect(
      creds.setStatic(ORG, "app_v", { type: "bearer", ownership: "personal" }, org, {
        token: TOKEN,
      }),
    ).rejects.toMatchObject({ code: "validation_failed" });
    await expect(
      creds.setStatic(ORG, "app_v", { type: "none" }, org, { token: TOKEN }),
    ).rejects.toMatchObject({ code: "validation_failed" });
    const h: StaticAuth = { type: "headers", ownership: "org", names: ["X-A"] };
    await expect(
      creds.setStatic(ORG, "app_v", h, org, { headers: { "X-B": secret } }),
    ).rejects.toMatchObject({ code: "validation_failed" });
    expect(await creds.status(ORG, "app_v", basic, "u1")).toBe("missing");
  });

  it("basic 与 headers 的值读出后被打码", async () => {
    const pw = "basic-password-123456";
    await creds.setStatic(ORG, "app_rb", { type: "basic", ownership: "org" }, org, {
      username: "bob",
      password: pw,
    });
    const inj = await creds.injection(ORG, "app_rb", { type: "basic", ownership: "org" }, "a1");
    const hv = "header-value-abcdef123456";
    const h: StaticAuth = { type: "headers", ownership: "org", names: ["X-H"] };
    await creds.setStatic(ORG, "app_rh", h, org, { headers: { "X-H": hv } });
    await creds.injection(ORG, "app_rh", h, "a1");
    lines.length = 0;
    log.info("outgoing", { a: pw, b: inj.headers.Authorization, c: hv });
    const out = lines.join("\n");
    expect(out).not.toContain(pw);
    expect(out).not.toContain(hv);
    expect(out).not.toContain(inj.headers.Authorization as string);
  });

  it("密文损坏（非 JSON）按缺失处理，不抛 SyntaxError", async () => {
    const { createSecrets } = await import("../../src/ctx/secrets.js");
    await createSecrets(raw, ring, "kernel").set(ORG, "credentials:app:app_bad:org", "not json");
    await expect(
      creds.injection(ORG, "app_bad", { type: "bearer", ownership: "org" }, "a1"),
    ).rejects.toBeInstanceOf(CredentialMissing);
  });

  it("connectorId / accountId 含冒号时拒绝", async () => {
    await expect(
      creds.injection(ORG, "a:b", { type: "bearer", ownership: "org" }, "u1"),
    ).rejects.toThrow(/invalid connectorId/);
    await expect(
      creds.status(ORG, "app", { type: "bearer", ownership: "personal" }, "u:1"),
    ).rejects.toThrow(/invalid accountId/);
  });
});

describe("connector setup readiness parity", () => {
  const orgId = "org_connector_setup_parity";
  const memberId = "setup-member";
  const tokenUrl = "https://example.com/token";
  type StaticWithSecret = Exclude<StaticAuth, { type: "none" }>;
  type OAuthCode = Extract<ConnectorAuth, { type: "oauth_code" }>;

  const ownerships = { org: "org", personal: "personal" } as const satisfies {
    [Owner in Ownership]: Owner;
  };
  const staticShapes = {
    bearer: [{ type: "bearer" }],
    basic: [{ type: "basic" }],
    headers: [{ type: "headers", names: ["X-Test"] }],
    api_key: [
      { type: "api_key", in: "header", name: "X-Test" },
      { type: "api_key", in: "query", name: "key" },
    ],
  } satisfies {
    [Kind in StaticWithSecret["type"]]: Omit<
      Extract<StaticWithSecret, { type: Kind }>,
      "ownership"
    >[];
  };

  const oauthCode = {
    dcr: [{ type: "oauth_code", ownership: "personal", discovery: "mcp", client: "dcr" }],
    manual: [
      { type: "oauth_code", ownership: "personal", discovery: "mcp", client: "manual" },
      {
        type: "oauth_code",
        ownership: "personal",
        discovery: "manual",
        client: "manual",
        authorizationUrl: "https://example.com/authorize",
        tokenUrl,
      },
    ],
  } satisfies { [Mode in OAuthCode["client"]]: (OAuthCode & { client: Mode })[] };

  const auths = [
    { type: "none" },
    { type: "oauth_client", ownership: "org", tokenUrl },
    ...Object.values(oauthCode).flat(),
    ...Object.values(staticShapes)
      .flat()
      .flatMap((shape) => Object.values(ownerships).map((ownership) => ({ ...shape, ownership }))),
  ] satisfies ConnectorAuth[];
  const staticSecrets = {
    bearer: { token: TOKEN },
    api_key: { token: TOKEN },
    basic: { username: "test", password: "test-password" },
    headers: { headers: { "X-Test": "test-header" } },
  } satisfies Record<StaticWithSecret["type"], StaticSecret>;

  beforeAll(async () => {
    await kernelDb(raw)
      .insertInto("orgs")
      .values({
        id: orgId,
        slug: "connector-setup-parity",
        name: "Connector Setup",
        created_by: null,
      })
      .execute();
  });

  it("covers every connector auth type", () => {
    expectTypeOf<(typeof auths)[number]["type"]>().toEqualTypeOf<ConnectorAuth["type"]>();
    expect(new Set(auths.map((auth) => ConnectorAuthSchema.parse(auth).type))).toEqual(
      new Set(ConnectorAuthSchema.options.map((option) => option.shape.type.value)),
    );
  });

  const cases = auths.flatMap((auth) => {
    const label = [
      auth.type,
      "ownership" in auth && auth.ownership,
      "client" in auth && auth.client,
      "discovery" in auth && auth.discovery,
      "in" in auth && auth.in,
    ]
      .filter(Boolean)
      .join(" ");
    return [false, true].map((hasCredential) => ({
      auth,
      label,
      hasCredential,
      credentialState: hasCredential ? "with a credential" : "without a credential",
    }));
  });

  async function putCredential(id: string, auth: ConnectorAuth) {
    if (auth.type === "oauth_client" || auth.type === "oauth_code") {
      await creds.setOAuthClient(orgId, id, {
        clientId: "test",
        authMethod: "none",
        tokenEndpoint: tokenUrl,
      });
      if (auth.type === "oauth_code") {
        await creds.setOAuthTokens(orgId, id, user(memberId), {
          access_token: TOKEN,
          expires_at: null,
          token_type: "Bearer",
        });
      }
      return;
    }

    // A connector with no auth can still have a stale credential from an earlier configuration.
    const credentialAuth =
      auth.type === "none" ? ({ type: "bearer", ownership: "org" } as const) : auth;
    const owner = credentialAuth.ownership === "org" ? org : user(memberId);
    await creds.setStatic(orgId, id, credentialAuth, owner, staticSecrets[credentialAuth.type]);
  }

  it.each(cases)(
    "$label $credentialState agrees with setupNeed",
    async ({ auth, hasCredential }) => {
      const db = kernelDb(raw);
      const id = randomUUID();
      await db
        .insertInto("connectors")
        .values({
          id,
          org_id: orgId,
          slug: id,
          name: "Setup readiness",
          connector: "mcp",
          auth: JSON.stringify(auth),
          created_by: null,
        })
        .execute();
      if (hasCredential) await putCredential(id, auth);

      const { ready } = await db
        .selectFrom("connectors")
        .select(({ ref }) =>
          sql<boolean>`${connectorReady(db, orgId, ref("id"), ref("auth"))}`.as("ready"),
        )
        .where("org_id", "=", orgId)
        .where("id", "=", id)
        .executeTakeFirstOrThrow();
      const setup = await connectorSetup(creds, orgId, id, auth);
      expect(ready).toBe(setup === "ready");
    },
  );
});
