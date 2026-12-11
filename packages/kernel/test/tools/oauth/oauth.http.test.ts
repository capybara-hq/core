import {
  type FakeMcpServer,
  type FakeOAuthServer,
  type FakeOAuthServerOptions,
  fakeExtensionEntry,
  startFakeMcpServer,
  startFakeOAuthServer,
  startTestPostgres,
  startTestRedis,
  type TestContainer,
} from "@capybara-hq/testing";
import { Redis } from "ioredis";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConversationEvent } from "../../../src/conversations/events.js";
import { type KernelSchemaDb, kernelDb } from "../../../src/db/kernel-schema.js";
import { createDb } from "../../../src/db/pool.js";
import { ExtensionRegistry } from "../../../src/extensions/registry.js";
import {
  currentScope,
  type OrgScope,
  withOrgScope,
} from "../../../src/infra/database/org-scope.js";
import { createLogger } from "../../../src/log.js";
import { ConnectorReferences } from "../../../src/tools/connector-references.js";
import { type ConnectorAuth, Credentials } from "../../../src/tools/credentials.js";
import { ToolRegistry } from "../../../src/tools/registry.js";
import { truncateTables } from "../../helpers/db.js";
import { onlyBuiltins } from "../../helpers/disabled-tools.js";
import { accountsFor } from "../../helpers/identity.js";
import { testMembers } from "../../helpers/members.js";
import { MODEL_FAKE } from "../../helpers/model-plugins.js";
import {
  createConv,
  enableConnectorExtensions,
  enableModelProviders,
  eventsOf,
  PW,
  postMessage,
  type Req,
  runConfig,
  session,
  startKernel,
  type TestKernel,
  waitForTerminal,
} from "../../helpers/runs.js";

/**
 * Task 15：OAuth 端到端（单副本）。假授权服务器 + 要求其签发的 bearer 的假 MCP 服务：
 * 安装（MCP 发现 + DCR / 不支持 DCR / 手填 client / 客户端凭据）、连接（PKCE、state 单次有效、浏览器绑定、
 * 防开放重定向）、首次连接触发刷新（A16）、调用前过期刷新、401 刷新重试、refresh 失败 → 需要连接；
 * token 不出现在日志、事件与 HTTP 响应中。
 */

const CONNECTOR = fakeExtensionEntry("fake-connector");
const PUBLIC_URL = "https://capybara.example.com";
const CALLBACK = `${PUBLIC_URL}/api/v1/oauth/callback`;

let pgc: TestContainer;
let rd: TestContainer;
let k: TestKernel;
let raw: ReturnType<typeof createDb>;
let db: KernelSchemaDb;
let redis: Redis;
let req: Req;
let ownerId: string;
let orgId: string;
const logLines: string[] = [];
const httpBodies: string[] = [];
const stops: (() => Promise<void>)[] = [];

const ofType = <T extends ConversationEvent["type"]>(evs: ConversationEvent[], type: T) =>
  evs.filter((e): e is Extract<ConversationEvent, { type: T }> => e.type === type);

beforeAll(async () => {
  [pgc, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
  k = await startKernel(
    runConfig(
      { pg: pgc.url, redis: rd.url },
      {
        extensions: [MODEL_FAKE, CONNECTOR],
        extensionPermissions: { autoApprove: true },
        extensionConfig: { "fake-connector": {} },
        roles: ["api", "worker"],
        http: { port: 0, publicUrl: PUBLIC_URL },
        auth: { cookieSecure: false },
        tools: { timeoutMs: 5_000, oauthAllowInsecureLoopback: true },
      },
    ),
    { env: {}, logger: createLogger("info", { write: (l) => logLines.push(l) }) },
  );
  raw = createDb(pgc.url, 5);
  db = kernelDb(raw);
  redis = new Redis(rd.url);
});

afterAll(async () => {
  await k?.close();
  redis?.disconnect();
  await raw?.destroy();
  await Promise.all([pgc?.stop(), rd?.stop()]);
});

beforeEach(async () => {
  await truncateTables(raw, "capybara.accounts, capybara.orgs, capybara.audit_events");
  ownerId = (await accountsFor(db).createLocal({ login: "owner", password: PW, displayName: "O" }))
    .id;
  req = await session(k, "owner");
  const org = await call({ method: "POST", url: "/api/v1/orgs", payload: { name: "Acme" } });
  orgId = (org.json() as { org: { id: string } }).org.id;
  await enableConnectorExtensions(k, orgId);
  await enableModelProviders(k, orgId);
});

afterEach(async () => {
  for (const s of stops.splice(0).reverse()) await s();
});

async function call(opts: Parameters<Req>[0], as: Req = req) {
  const res = await as(opts);
  httpBodies.push(res.body, JSON.stringify(res.headers));
  return res;
}

/** 假授权服务器 + 用它签发的 token 鉴权的假 MCP 服务。 */
async function servers(
  asOpts: FakeOAuthServerOptions = {},
  advertise: "header" | "well-known" = "header",
): Promise<{ as: FakeOAuthServer; mcp: FakeMcpServer }> {
  const as = await startFakeOAuthServer(asOpts);
  stops.push(() => as.stop());
  const mcp = await startFakeMcpServer({
    verifyBearer: (t) => as.verify(t),
    protectedResource: { authorizationServers: [as.issuer], advertise },
    tools: [
      {
        name: "whoami",
        description: "Echo the caller",
        annotations: { readOnlyHint: true },
        handler: ({ headers }) => ({
          content: [{ type: "text", text: `you are ${headers.authorization}` }],
        }),
      },
    ],
  });
  stops.push(() => mcp.stop());
  return { as, mcp };
}

type AppJson = {
  id: string;
  tools: { name: string }[];
  credential: { ownership: string | null; status: string };
};

async function installDcr(mcp: FakeMcpServer): Promise<AppJson> {
  const res = await call({
    method: "POST",
    url: `/api/v1/orgs/${orgId}/connectors`,
    payload: {
      name: "Docs",
      slug: "docs",
      connector: "fake",
      endpoint: { url: mcp.url },
      auth: { type: "oauth_code", ownership: "personal", discovery: "mcp", client: "dcr" },
    },
  });
  expect(res.statusCode, res.body).toBe(201);
  return (res.json() as { connector: AppJson }).connector;
}

async function getConnector(connectorId: string, as: Req = req): Promise<AppJson> {
  const res = await call(
    { method: "GET", url: `/api/v1/orgs/${orgId}/connectors/${connectorId}` },
    as,
  );
  expect(res.statusCode, res.body).toBe(200);
  return (res.json() as { connector: AppJson }).connector;
}

/** 发起连接，返回授权 URL。 */
async function connect(connectorId: string, as: Req = req, returnTo?: string): Promise<URL> {
  const res = await call(
    {
      method: "POST",
      url: `/api/v1/orgs/${orgId}/connectors/${connectorId}/connect`,
      payload: returnTo === undefined ? {} : { returnTo },
    },
    as,
  );
  expect(res.statusCode, res.body).toBe(200);
  return new URL((res.json() as { authorizationUrl: string }).authorizationUrl);
}

/** 浏览器访问授权 URL（假授权服务器自动批准），返回回跳到内核回调的 path + query。 */
async function approve(url: URL): Promise<string> {
  const res = await fetch(url, { redirect: "manual" });
  expect(res.status).toBe(302);
  const back = new URL(res.headers.get("location") as string);
  expect(`${back.origin}${back.pathname}`).toBe(CALLBACK);
  return `${back.pathname}${back.search}`;
}

/** 回调：返回 302 的 Location。 */
async function callback(path: string, as: Req = req): Promise<string> {
  const res = await call({ method: "GET", url: path, csrf: false }, as);
  expect(res.statusCode, res.body).toBe(302);
  return res.headers.location as string;
}

async function connectFully(connectorId: string, as: Req = req): Promise<string> {
  return callback(await approve(await connect(connectorId, as)), as);
}

async function agentFor(connectorId: string): Promise<string> {
  const res = await call({
    method: "POST",
    url: `/api/v1/orgs/${orgId}/agents`,
    payload: {
      definition: {
        name: "Helper",
        instructions: "Be helpful.",
        model: { provider: "model-fake", model: "fake-1" },
        disabledTools: onlyBuiltins([{ kind: "connector", connectorId, tools: "all" }]),
      },
      visibility: "org",
    },
  });
  expect(res.statusCode, res.body).toBe(201);
  return (res.json() as { agent: { id: string } }).agent.id;
}

async function runTool(convId: string, n: number, key: string) {
  await postMessage(req, orgId, convId, `tool:${key}:{}`);
  await waitForTerminal(db, convId, n, 20_000);
  return ofType(await eventsOf(db, convId), "tool_result").at(-1)?.payload;
}

const refreshes = (as: FakeOAuthServer) =>
  as.tokenRequests.filter((r) => r.grantType === "refresh_token");

describe("安装", () => {
  it("MCP 发现 + DCR：不做首次 listTools（A16），client 以组织级凭据存储；当前用户需要连接", async () => {
    const { as, mcp } = await servers();
    const app = await installDcr(mcp);
    expect(app.tools).toEqual([]);
    expect(app.credential).toEqual({ ownership: "personal", status: "missing" });
    expect(as.registrations).toHaveLength(1);
    expect(as.registrations[0]).toMatchObject({ redirect_uris: [CALLBACK] });
    const keys = await db
      .selectFrom("secrets")
      .select("key")
      .where("org_id", "=", orgId)
      .orderBy("key")
      .execute();
    expect(keys.map((r) => r.key)).toEqual([`credentials:app:${app.id}:client`]);
    // MCP 服务只收到未带凭据的发现探测，没有工具调用
    expect(mcp.requests.every((r) => r.headers.authorization === undefined)).toBe(true);
  });

  it("the one-connector read gives managers the OAuth redirect URI, members nothing", async () => {
    const { mcp } = await servers();
    const app = await installDcr(mcp);
    expect(await getConnector(app.id)).toMatchObject({ oauthCallbackUrl: CALLBACK });
    const mem = await accountsFor(db).createLocal({ login: "mem", password: PW, displayName: "M" });
    await testMembers(db).add(orgId, mem.id, "member", ownerId);
    const asMember = await getConnector(app.id, await session(k, "mem"));
    expect(asMember).not.toHaveProperty("oauthCallbackUrl");
  });

  it("受保护资源元数据只在 well-known 位置也能安装", async () => {
    const { mcp } = await servers({}, "well-known");
    await installDcr(mcp);
  });

  it("不支持 DCR → 502 connector.connect_failed 带 dcr_unsupported，什么都不写；改填 client 后安装成功", async () => {
    const { mcp } = await servers({
      dcr: false,
      clients: [{ clientId: "manual-client", clientSecret: "manual-secret-0123456789" }],
    });
    const res = await call({
      method: "POST",
      url: `/api/v1/orgs/${orgId}/connectors`,
      payload: {
        name: "Docs",
        slug: "docs",
        connector: "fake",
        endpoint: { url: mcp.url },
        auth: { type: "oauth_code", ownership: "personal", discovery: "mcp", client: "dcr" },
      },
    });
    expect(res.statusCode, res.body).toBe(502);
    const err = (res.json() as { error: { code: string; details: { reason: string }[] } }).error;
    expect(err.code).toBe("connector.connect_failed");
    expect(err.details.map((d) => d.reason)).toEqual(["dcr_unsupported"]);
    expect(await db.selectFrom("connectors").select("id").execute()).toEqual([]);
    expect(
      await db.selectFrom("secrets").select("key").where("org_id", "=", orgId).execute(),
    ).toEqual([]);

    const ok = await call({
      method: "POST",
      url: `/api/v1/orgs/${orgId}/connectors`,
      payload: {
        name: "Docs",
        slug: "docs",
        connector: "fake",
        endpoint: { url: mcp.url },
        auth: { type: "oauth_code", ownership: "personal", discovery: "mcp", client: "manual" },
        credential: { clientId: "manual-client", clientSecret: "manual-secret-0123456789" },
      },
    });
    expect(ok.statusCode, ok.body).toBe(201);
    const connectorId = (ok.json() as { connector: AppJson }).connector.id;
    const back = await connectFully(connectorId);
    expect(back).toBe(`${PUBLIC_URL}/account/connections?connected=${connectorId}`);
  });

  it("手填 client 但没给 credential → validation_failed；DCR 必须配合 MCP 发现", async () => {
    const { mcp } = await servers();
    const missing = await call({
      method: "POST",
      url: `/api/v1/orgs/${orgId}/connectors`,
      payload: {
        name: "Docs",
        connector: "fake",
        endpoint: { url: mcp.url },
        auth: { type: "oauth_code", ownership: "personal", discovery: "mcp", client: "manual" },
      },
    });
    expect(missing.statusCode).toBe(400);
    expect(missing.json()).toMatchObject({
      error: { code: "validation_failed", details: [{ path: "credential" }] },
    });
    const dcrManual = await call({
      method: "POST",
      url: `/api/v1/orgs/${orgId}/connectors`,
      payload: {
        name: "Docs",
        connector: "fake",
        endpoint: { url: mcp.url },
        auth: {
          type: "oauth_code",
          ownership: "personal",
          discovery: "manual",
          authorizationUrl: "https://as.example.com/authorize",
          tokenUrl: "https://as.example.com/token",
          client: "dcr",
        },
      },
    });
    expect(dcrManual.statusCode).toBe(400);
    expect(dcrManual.json()).toMatchObject({ error: { code: "validation_failed" } });
  });

  it("客户端凭据（组织级）：安装时取 token 并 listTools；调用用组织 token", async () => {
    const { as, mcp } = await servers({
      clients: [{ clientId: "svc", clientSecret: "svc-secret-0123456789abc" }],
    });
    const res = await call({
      method: "POST",
      url: `/api/v1/orgs/${orgId}/connectors`,
      payload: {
        name: "Svc",
        slug: "svc",
        connector: "fake",
        endpoint: { url: mcp.url },
        auth: {
          type: "oauth_client",
          ownership: "org",
          tokenUrl: `${as.issuer}/token`,
          scopes: ["docs.read"],
        },
        credential: { clientId: "svc", clientSecret: "svc-secret-0123456789abc" },
      },
    });
    expect(res.statusCode, res.body).toBe(201);
    const app = (res.json() as { connector: AppJson }).connector;
    expect(app.tools.map((t) => t.name)).toEqual(["whoami"]);
    expect(app.credential).toEqual({ ownership: "org", status: "connected" });
    expect(as.tokenRequests).toMatchObject([
      { grantType: "client_credentials", clientId: "svc", scope: "docs.read" },
    ]);

    const convId = await createConv(req, orgId, await agentFor(app.id));
    const r = await runTool(convId, 1, "mcp__svc__whoami");
    expect(r).toMatchObject({ content: "you are [REDACTED]", isError: false });
    // token 缓存于凭据存储：调用没有再取 token
    expect(as.tokenRequests).toHaveLength(1);

    const bad = await call({
      method: "POST",
      url: `/api/v1/orgs/${orgId}/connectors`,
      payload: {
        name: "Svc2",
        connector: "fake",
        endpoint: { url: mcp.url },
        auth: { type: "oauth_client", ownership: "org", tokenUrl: `${as.issuer}/token` },
        credential: { clientId: "svc", clientSecret: "wrong-secret-0123456789" },
      },
    });
    expect(bad.statusCode, bad.body).toBe(502);
    expect(bad.json()).toMatchObject({ error: { code: "connector.connect_failed" } });
  });

  it("OAuth 连接器的个人 / 组织凭据只能经连接流程写入（PUT 凭据 → validation_failed）", async () => {
    const { mcp } = await servers();
    const app = await installDcr(mcp);
    const put = await call({
      method: "PUT",
      url: `/api/v1/orgs/${orgId}/connectors/${app.id}/credentials/me`,
      payload: { token: "a-token-of-some-length" },
    });
    expect(put.statusCode).toBe(400);
    expect(put.json()).toMatchObject({ error: { code: "validation_failed" } });
  });
});

describe("连接（授权码 + PKCE）", () => {
  it("uses PKCE S256, consumes ten-minute state and refreshes tools in the initiating org", async () => {
    const { as, mcp } = await servers();
    const app = await installDcr(mcp);
    const url = await connect(app.id);
    const q = url.searchParams;
    expect(`${url.origin}${url.pathname}`).toBe(`${as.issuer}/authorize`);
    expect(q.get("response_type")).toBe("code");
    expect(q.get("code_challenge_method")).toBe("S256");
    expect(q.get("code_challenge")).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(q.get("redirect_uri")).toBe(CALLBACK);
    expect(q.get("resource")).toBe(mcp.url);
    const state = q.get("state") as string;
    expect(state.length).toBeGreaterThanOrEqual(32);
    const ttl = await redis.ttl(`capk:oauth-state:${state}`);
    expect(ttl).toBeGreaterThan(590);
    expect(ttl).toBeLessThanOrEqual(600);
    // 状态里不含明文 PKCE challenge 之外的东西对外可见：授权 URL 不带 verifier
    expect(url.toString()).not.toContain("verifier");

    const credentials = k.app.get(Credentials);
    const readClient = credentials.oauthClient.bind(credentials);
    let callbackScope: OrgScope | undefined;
    using capture = vi
      .spyOn(credentials, "oauthClient")
      .mockImplementationOnce((org, connector) => {
        callbackScope = currentScope();
        return readClient(org, connector);
      });
    const back = await callback(await approve(url));
    expect(callbackScope).toEqual({ kind: "org", orgId });
    expect(capture).toHaveBeenCalledWith(orgId, app.id);
    expect(back).toBe(`${PUBLIC_URL}/account/connections?connected=${app.id}`);
    expect(await redis.exists(`capk:oauth-state:${state}`)).toBe(0);
    const tokenReq = as.tokenRequests.find((r) => r.grantType === "authorization_code");
    expect(tokenReq).toMatchObject({ status: 200, resource: mcp.url });

    // A16：首次连接用该成员的 token 刷新工具清单
    const after = await getConnector(app.id);
    expect(after.credential.status).toBe("connected");
    expect(after.tools.map((t) => t.name)).toEqual(["whoami"]);

    const convId = await createConv(req, orgId, await agentFor(app.id));
    const r = await runTool(convId, 1, "mcp__docs__whoami");
    expect(r).toMatchObject({ content: "you are [REDACTED]", isError: false });
    expect(mcp.calls.at(-1)?.headers.authorization).toMatch(/^Bearer at_/);
  });

  it("回跳页面：只接受站内相对路径；带上 connected 参数", async () => {
    const { mcp } = await servers();
    const app = await installDcr(mcp);
    for (const bad of ["https://evil.example.com/x", "//evil.example.com", "/\\evil.com", "x"]) {
      const res = await call({
        method: "POST",
        url: `/api/v1/orgs/${orgId}/connectors/${app.id}/connect`,
        payload: { returnTo: bad },
      });
      expect(res.statusCode, bad).toBe(400);
      expect(res.json()).toMatchObject({
        error: { code: "validation_failed", details: [{ path: "returnTo" }] },
      });
    }
    const url = await connect(app.id, req, "/zh/chat/abc?tab=1");
    const back = await callback(await approve(url));
    expect(back).toBe(`${PUBLIC_URL}/zh/chat/abc?tab=1&connected=${app.id}`);
  });

  it("state 伪造 / 重放 / 过期 → 回跳带错误码，不换 token", async () => {
    const { as, mcp } = await servers();
    const app = await installDcr(mcp);
    const forged = await callback("/api/v1/oauth/callback?code=abc&state=forged-state-value");
    expect(forged).toBe(`${PUBLIC_URL}/account/connections?oauth_error=state_invalid`);

    const path = await approve(await connect(app.id));
    expect(await callback(path)).toContain("connected=");
    // 同一 state 第二次使用（重放）
    expect(await callback(path)).toBe(
      `${PUBLIC_URL}/account/connections?oauth_error=state_invalid`,
    );

    // 过期：Redis 键到期即不存在
    const url = await connect(app.id);
    await redis.del(`capk:oauth-state:${url.searchParams.get("state")}`);
    expect(await callback(await approve(url))).toBe(
      `${PUBLIC_URL}/account/connections?oauth_error=state_invalid`,
    );
    expect(as.tokenRequests.filter((r) => r.grantType === "authorization_code")).toHaveLength(1);
  });

  it("回调必须来自发起连接的浏览器（防把别人的授权连到自己账号上）", async () => {
    const { as, mcp } = await servers();
    const app = await installDcr(mcp);
    await accountsFor(db).createLocal({ login: "victim", password: PW, displayName: "V" });
    const victim = await session(k, "victim");
    const path = await approve(await connect(app.id));
    // 发起者把回跳链接发给另一个浏览器
    expect(await callback(path, victim)).toBe(
      `${PUBLIC_URL}/account/connections?oauth_error=session_mismatch`,
    );
    expect(as.tokenRequests).toEqual([]);
  });

  it("授权服务器回跳错误：只给错误码，不回显对方的描述", async () => {
    const { as, mcp } = await servers();
    const app = await installDcr(mcp);
    as.denyNext("access_denied", "<script>alert(1)</script>");
    const back = await callback(await approve(await connect(app.id)));
    expect(back).toBe(`${PUBLIC_URL}/account/connections?oauth_error=access_denied`);
    as.denyNext("temporarily_unavailable", "nope");
    const back2 = await callback(await approve(await connect(app.id)));
    expect(back2).toBe(`${PUBLIC_URL}/account/connections?oauth_error=provider_error`);
    expect((await getConnector(app.id)).credential.status).toBe("missing");
  });

  it("connect 只用于授权码连接器；非成员 404", async () => {
    const open = await startFakeMcpServer({ tools: [] });
    stops.push(() => open.stop());
    const res = await call({
      method: "POST",
      url: `/api/v1/orgs/${orgId}/connectors`,
      payload: {
        name: "Open",
        connector: "fake",
        endpoint: { url: open.url },
        auth: { type: "none" },
      },
    });
    expect(res.statusCode, res.body).toBe(201);
    const connectorId = (res.json() as { connector: AppJson }).connector.id;
    const c = await call({
      method: "POST",
      url: `/api/v1/orgs/${orgId}/connectors/${connectorId}/connect`,
      payload: {},
    });
    expect(c.statusCode).toBe(400);
    expect(c.json()).toMatchObject({
      error: { code: "validation_failed", details: [{ path: "auth" }] },
    });
    await accountsFor(db).createLocal({
      login: "outsider",
      password: PW,
      displayName: "X",
    });
    const outsider = await session(k, "outsider");
    const c2 = await call(
      {
        method: "POST",
        url: `/api/v1/orgs/${orgId}/connectors/${connectorId}/connect`,
        payload: {},
      },
      outsider,
    );
    expect(c2.statusCode).toBe(404);
  });
});

describe("刷新", () => {
  it("refuses the wrong destination or acting account before retrieving a personal token", async () => {
    const { mcp } = await servers();
    const app = await installDcr(mcp);
    const credentials = k.app.get(Credentials);
    const provider = k.app.get(ToolRegistry).findConnector("fake");
    const instance = k.app.get(ExtensionRegistry).current("fake-connector");
    if (!provider || !instance) throw new Error("Expected the serving test connector");
    const saved = await db
      .selectFrom("connectors")
      .select(["auth", "endpoint"])
      .where("id", "=", app.id)
      .where("org_id", "=", orgId)
      .executeTakeFirstOrThrow();
    const auth = saved.auth as ConnectorAuth;
    await withOrgScope(orgId, () =>
      credentials.setOAuthTokens(
        orgId,
        app.id,
        { kind: "user", accountId: ownerId },
        {
          access_token: "unread-personal-token",
          expires_at: null,
          token_type: "Bearer",
        },
      ),
    );
    const tokenRead = vi.spyOn(credentials, "oauthTokens");
    const grant = vi.spyOn(instance, "confirmPersonalCredentials");
    try {
      await withOrgScope(orgId, async () => {
        await expect(
          credentials.injection(orgId, app.id, auth, ownerId, {
            operation: "tool",
            connector: provider,
            endpoint: { url: "https://other.example/mcp" },
          }),
        ).rejects.toMatchObject({ code: "oauth.audience_mismatch" });
        await expect(
          credentials.injection(orgId, app.id, auth, "not-a-member", {
            operation: "tool",
            connector: provider,
            endpoint: saved.endpoint,
          }),
        ).rejects.toMatchObject({ code: "forbidden" });
        grant.mockResolvedValue(false);
        await expect(
          credentials.injection(orgId, app.id, auth, ownerId, {
            operation: "tool",
            connector: provider,
            endpoint: saved.endpoint,
          }),
        ).rejects.toMatchObject({ code: "forbidden" });
      });
      expect(tokenRead.mock.calls.filter(([, id]) => id === app.id)).toEqual([]);
    } finally {
      tokenRead.mockRestore();
      grant.mockRestore();
    }
  });

  it("prompts the owner to reconnect an OAuth link without an audience, then uses the new link", async () => {
    const { mcp } = await servers();
    const app = await installDcr(mcp);
    await connectFully(app.id);
    const owner = { kind: "user" as const, accountId: ownerId };
    const credentials = k.app.get(Credentials);
    await withOrgScope(orgId, async () => {
      const tokens = await credentials.oauthTokens(orgId, app.id, owner);
      if (!tokens) throw new Error("Expected a linked OAuth credential");
      const { access_token, refresh_token, expires_at, token_type } = tokens;
      await credentials.setOAuthTokens(orgId, app.id, owner, {
        access_token,
        ...(refresh_token !== undefined && { refresh_token }),
        expires_at,
        token_type,
      });
    });
    const convId = await createConv(req, orgId, await agentFor(app.id));
    expect(await runTool(convId, 1, "mcp__docs__whoami")).toMatchObject({
      isError: true,
      content: expect.stringContaining("reconnect"),
    });
    expect(
      ofType(await eventsOf(db, convId), "connection_required").map((e) => e.payload),
    ).toMatchObject([{ appId: app.id, appName: "Docs", reconnect: true }]);
    await connectFully(app.id);
    expect(await runTool(convId, 2, "mcp__docs__whoami")).toMatchObject({ isError: false });
  });

  it("access token 将在 60 秒内过期 → 调用前刷新（refresh 轮换）", async () => {
    const { as, mcp } = await servers({ accessTokenTtl: 30 });
    const app = await installDcr(mcp);
    await connectFully(app.id);
    const before = refreshes(as).length;
    const convId = await createConv(req, orgId, await agentFor(app.id));
    const r = await runTool(convId, 1, "mcp__docs__whoami");
    expect(r?.isError).toBe(false);
    expect(refreshes(as).length).toBeGreaterThan(before);
    expect(refreshes(as).every((x) => x.status === 200)).toBe(true);
  });

  it("a 401 refreshes once and the retry succeeds with a new reference to the new token", async () => {
    const { as, mcp } = await servers();
    const app = await installDcr(mcp);
    await connectFully(app.id);
    as.revokeAccessTokens();
    const issued = vi.spyOn(k.app.get(ConnectorReferences), "issue");
    try {
      const convId = await createConv(req, orgId, await agentFor(app.id));
      const r = await runTool(convId, 1, "mcp__docs__whoami");
      expect(r).toMatchObject({ content: "you are [REDACTED]", isError: false });
      expect(refreshes(as)).toMatchObject([{ status: 200 }]);
      // every request got its own reference; the retry's points at the refreshed token
      const refs = issued.mock.results.map((x) => x.value as string);
      expect(new Set(refs).size).toBe(refs.length);
      const tokens = issued.mock.calls.map(([a]) => a.injection.headers.Authorization);
      expect(new Set(tokens).size).toBe(2);
      expect(issued.mock.calls.every(([a]) => a.plugin === "fake-connector")).toBe(true);
    } finally {
      issued.mockRestore();
    }
  });

  it("a connector disabled before the first credential read is a tool error, not a failed run", async () => {
    const { mcp } = await servers();
    const app = await installDcr(mcp);
    await connectFully(app.id);
    const credentials = k.app.get(Credentials);
    const original = credentials.injection.bind(credentials);
    // the admission check already passed; the switch lands before the credential is read
    const read = vi
      .spyOn(credentials, "injection")
      .mockImplementation(async (...args: Parameters<Credentials["injection"]>) => {
        await db
          .updateTable("connectors")
          .set({ status: "disabled" })
          .where("id", "=", app.id)
          .where("org_id", "=", orgId)
          .execute();
        return original(...args);
      });
    try {
      const convId = await createConv(req, orgId, await agentFor(app.id));
      const r = await runTool(convId, 1, "mcp__docs__whoami");
      expect(read).toHaveBeenCalled();
      expect(r).toMatchObject({
        isError: true,
        content: "The connector is disabled; ask an administrator to enable it",
      });
      expect(ofType(await eventsOf(db, convId), "run_failed")).toEqual([]);
    } finally {
      read.mockRestore();
    }
  });

  it("a connector disabled while a 401 refresh starts is a tool error, not a failed run", async () => {
    const { as, mcp } = await servers();
    const app = await installDcr(mcp);
    await connectFully(app.id);
    as.revokeAccessTokens();
    const credentials = k.app.get(Credentials);
    const original = credentials.onUnauthorized.bind(credentials);
    // the admission check already passed; the switch lands before the refresh reads the client
    const refresh = vi
      .spyOn(credentials, "onUnauthorized")
      .mockImplementation(async (...args: Parameters<Credentials["onUnauthorized"]>) => {
        await db
          .updateTable("connectors")
          .set({ status: "disabled" })
          .where("id", "=", app.id)
          .where("org_id", "=", orgId)
          .execute();
        return original(...args);
      });
    try {
      const convId = await createConv(req, orgId, await agentFor(app.id));
      const r = await runTool(convId, 1, "mcp__docs__whoami");
      expect(refresh).toHaveBeenCalledTimes(1);
      expect(r).toMatchObject({
        isError: true,
        content: "The connector is disabled; ask an administrator to enable it",
      });
      expect(ofType(await eventsOf(db, convId), "run_failed")).toEqual([]);
      expect(refreshes(as)).toEqual([]);
    } finally {
      refresh.mockRestore();
    }
  });

  it("refresh 失败 → 凭据失效、connection_required 与工具错误；之后重新连接即可", async () => {
    const { as, mcp } = await servers();
    const app = await installDcr(mcp);
    await connectFully(app.id);
    as.revokeAccessTokens();
    as.revokeRefreshTokens();
    const convId = await createConv(req, orgId, await agentFor(app.id));
    const r = await runTool(convId, 1, "mcp__docs__whoami");
    expect(r).toMatchObject({
      isError: true,
      content:
        "The user has not connected Docs. A connect card was shown; ask the user to connect, then retry.",
    });
    const evs = await eventsOf(db, convId);
    expect(ofType(evs, "connection_required").map((e) => e.payload)).toMatchObject([
      { appId: app.id, appName: "Docs" },
    ]);
    expect((await getConnector(app.id)).credential.status).toBe("missing");

    await connectFully(app.id);
    const r2 = await runTool(convId, 2, "mcp__docs__whoami");
    expect(r2?.isError).toBe(false);
  });

  it("token、refresh token 与 client secret 不出现在日志、事件、审计与 HTTP 响应中", async () => {
    const { as, mcp } = await servers({ accessTokenTtl: 30 });
    const app = await installDcr(mcp);
    await connectFully(app.id);
    const convId = await createConv(req, orgId, await agentFor(app.id));
    await runTool(convId, 1, "mcp__docs__whoami");
    as.revokeAccessTokens();
    await runTool(convId, 2, "mcp__docs__whoami");
    await call({ method: "GET", url: `/api/v1/orgs/${orgId}/conversations/${convId}/events` });
    const evs = await eventsOf(db, convId);
    const audits = await db.selectFrom("audit_events").selectAll().execute();
    expect(audits).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          action: "connector.credential.delegated",
          target: app.id,
          org_id: orgId,
          actor_account_id: ownerId,
          detail: expect.objectContaining({ operation: "tool" }),
        }),
      ]),
    );
    const secrets = as.issuedSecrets();
    expect(secrets.length).toBeGreaterThan(3);
    const haystacks: [string, string][] = [
      ["events", JSON.stringify(evs)],
      ["audit_events", JSON.stringify(audits)],
      ["logs", logLines.join("\n")],
      ["http", httpBodies.join("\n")],
    ];
    for (const [where, text] of haystacks) {
      for (const s of secrets) expect(text.includes(s), `secret leaked into ${where}`).toBe(false);
    }
  });
});

describe("Slack-like token endpoint (token_type user, errors as 200 ok:false)", () => {
  it("connects with token_type user and calls with Authorization: Bearer", async () => {
    const { as, mcp } = await servers({ dialect: "slack" });
    const app = await installDcr(mcp);
    expect(await connectFully(app.id)).toBe(
      `${PUBLIC_URL}/account/connections?connected=${app.id}`,
    );
    expect((await getConnector(app.id)).credential.status).toBe("connected");
    const convId = await createConv(req, orgId, await agentFor(app.id));
    const r = await runTool(convId, 1, "mcp__docs__whoami");
    expect(r).toMatchObject({ content: "you are [REDACTED]", isError: false });
    expect(as.tokenRequests.map((t) => t.status)).toEqual([200]);
  });

  it("a dead refresh token (200 invalid_refresh_token) asks the person to reconnect", async () => {
    const { as, mcp } = await servers({ dialect: "slack" });
    const app = await installDcr(mcp);
    await connectFully(app.id);
    as.revokeAccessTokens();
    as.revokeRefreshTokens();
    const convId = await createConv(req, orgId, await agentFor(app.id));
    const r = await runTool(convId, 1, "mcp__docs__whoami");
    expect(r).toMatchObject({
      isError: true,
      content:
        "The user has not connected Docs. A connect card was shown; ask the user to connect, then retry.",
    });
    expect(refreshes(as)).toMatchObject([{ status: 200, error: "invalid_refresh_token" }]);
    expect((await getConnector(app.id)).credential.status).toBe("missing");
  });
});

describe("轮换客户端与其他校验", () => {
  it("A18：客户端凭据连接器 PUT 组织凭据 → 先验证再替换客户端与组织 token；错误密钥 502 且不改动", async () => {
    const { as, mcp } = await servers({
      clients: [
        { clientId: "svc", clientSecret: "svc-secret-0123456789abc" },
        { clientId: "svc2", clientSecret: "svc2-secret-0123456789abc" },
      ],
    });
    const res = await call({
      method: "POST",
      url: `/api/v1/orgs/${orgId}/connectors`,
      payload: {
        name: "Svc",
        slug: "svc",
        connector: "fake",
        endpoint: { url: mcp.url },
        auth: {
          type: "oauth_client",
          ownership: "org",
          tokenUrl: `${as.issuer}/token`,
          tokenAuthMethod: "client_secret_post",
        },
        credential: { clientId: "svc", clientSecret: "svc-secret-0123456789abc" },
      },
    });
    expect(res.statusCode, res.body).toBe(201);
    const connectorId = (res.json() as { connector: AppJson }).connector.id;
    expect(as.tokenRequests.at(-1)).toMatchObject({ clientId: "svc", clientAuth: "post" });

    const bad = await call({
      method: "PUT",
      url: `/api/v1/orgs/${orgId}/connectors/${connectorId}/credentials/org`,
      payload: { clientId: "svc2", clientSecret: "wrong-secret-0123456789" },
    });
    expect(bad.statusCode, bad.body).toBe(502);
    expect(bad.json()).toMatchObject({ error: { code: "connector.connect_failed" } });

    const ok = await call({
      method: "PUT",
      url: `/api/v1/orgs/${orgId}/connectors/${connectorId}/credentials/org`,
      payload: { clientId: "svc2", clientSecret: "svc2-secret-0123456789abc" },
    });
    expect(ok.statusCode, ok.body).toBe(204);
    expect(as.tokenRequests.at(-1)).toMatchObject({
      clientId: "svc2",
      clientAuth: "post",
      status: 200,
    });
    const audits = await db
      .selectFrom("audit_events")
      .select(["action", "detail"])
      .where("action", "=", "connector.credential.set")
      .execute();
    expect(audits.map((a) => a.detail)).toEqual([{ type: "oauth_client", ownership: "org" }]);

    // 调用用新客户端换来的 token（缓存已替换，不再取 token）
    const before = as.tokenRequests.length;
    const convId = await createConv(req, orgId, await agentFor(connectorId));
    const r = await runTool(convId, 1, "mcp__svc__whoami");
    expect(r?.isError).toBe(false);
    expect(as.tokenRequests.length).toBe(before);

    const missingSecret = await call({
      method: "PUT",
      url: `/api/v1/orgs/${orgId}/connectors/${connectorId}/credentials/org`,
      payload: { clientId: "svc2" },
    });
    expect(missingSecret.statusCode).toBe(400);
  });

  it("A18：手填 client 的授权码连接器只替换客户端（成员 token 保留）；DCR 连接器不可替换", async () => {
    const { as, mcp } = await servers({
      clients: [
        { clientId: "m1", clientSecret: "m1-secret-0123456789abc" },
        { clientId: "m2", clientSecret: "m2-secret-0123456789abc" },
      ],
    });
    const res = await call({
      method: "POST",
      url: `/api/v1/orgs/${orgId}/connectors`,
      payload: {
        name: "Docs",
        slug: "docs",
        connector: "fake",
        endpoint: { url: mcp.url },
        auth: { type: "oauth_code", ownership: "personal", discovery: "mcp", client: "manual" },
        credential: { clientId: "m1", clientSecret: "m1-secret-0123456789abc" },
      },
    });
    expect(res.statusCode, res.body).toBe(201);
    const connectorId = (res.json() as { connector: AppJson }).connector.id;
    await connectFully(connectorId);
    const put = await call({
      method: "PUT",
      url: `/api/v1/orgs/${orgId}/connectors/${connectorId}/credentials/org`,
      payload: { clientId: "m2", clientSecret: "m2-secret-0123456789abc" },
    });
    expect(put.statusCode, put.body).toBe(204);
    expect((await getConnector(connectorId)).credential.status).toBe("connected");
    const url = await connect(connectorId);
    expect(url.searchParams.get("client_id")).toBe("m2");

    // DCR 注册的客户端不能被替换
    const other = await servers();
    const dcr = await call({
      method: "POST",
      url: `/api/v1/orgs/${orgId}/connectors`,
      payload: {
        name: "Auto",
        slug: "auto",
        connector: "fake",
        endpoint: { url: other.mcp.url },
        auth: { type: "oauth_code", ownership: "personal", discovery: "mcp", client: "dcr" },
      },
    });
    expect(dcr.statusCode, dcr.body).toBe(201);
    const r = await call({
      method: "PUT",
      url: `/api/v1/orgs/${orgId}/connectors/${(dcr.json() as { connector: AppJson }).connector.id}/credentials/org`,
      payload: { clientId: "x", clientSecret: "y" },
    });
    expect(r.statusCode).toBe(400);
    expect(r.json()).toMatchObject({
      error: { code: "validation_failed", details: [{ path: "auth.client" }] },
    });
    expect(as.tokenRequests.filter((t) => t.clientId === "m2")).toEqual([]);
  });

  it("RFC 9207：回跳的 iss 与发起时的授权服务器不同 → issuer_mismatch，不换 token", async () => {
    const { as, mcp } = await servers();
    const app = await installDcr(mcp);
    as.forgeIssNext("https://evil.example.com");
    const back = await callback(await approve(await connect(app.id)));
    expect(back).toBe(`${PUBLIC_URL}/account/connections?oauth_error=issuer_mismatch`);
    expect(as.tokenRequests.filter((r) => r.grantType === "authorization_code")).toEqual([]);
  });

  it("已停用的连接器不能发起连接", async () => {
    const { mcp } = await servers();
    const app = await installDcr(mcp);
    const off = await call({
      method: "PATCH",
      url: `/api/v1/orgs/${orgId}/connectors/${app.id}`,
      payload: { status: "disabled" },
    });
    expect(off.statusCode, off.body).toBe(200);
    const c = await call({
      method: "POST",
      url: `/api/v1/orgs/${orgId}/connectors/${app.id}/connect`,
      payload: {},
    });
    expect(c.statusCode).toBe(400);
    expect(c.json()).toMatchObject({
      error: { code: "validation_failed", details: [{ path: "status" }] },
    });
  });
});

// Extra authorization parameters on oauth_code (#552, design 2026-11-22): a Google-like
// authorization server returns a refresh token only when the authorize request carried
// access_type=offline and prompt=consent.
const GOOGLE_PARAMS = { access_type: "offline", prompt: "consent" };
const GOOGLE_CLIENT = { clientId: "manual-client", clientSecret: "manual-secret-0123456789" };

const googleServers = (asOpts: FakeOAuthServerOptions = {}) =>
  servers({ refreshTokenOnlyWith: GOOGLE_PARAMS, ...asOpts });

const manualAuth = (as: FakeOAuthServer, extra: Record<string, unknown> = {}) => ({
  type: "oauth_code",
  ownership: "personal",
  discovery: "manual",
  authorizationUrl: `${as.issuer}/authorize`,
  tokenUrl: `${as.issuer}/token`,
  client: "manual",
  ...extra,
});

async function installAuth(mcp: FakeMcpServer, auth: Record<string, unknown>, credential?: object) {
  return call({
    method: "POST",
    url: `/api/v1/orgs/${orgId}/connectors`,
    payload: {
      name: "Docs",
      slug: "docs",
      connector: "fake",
      endpoint: { url: mcp.url },
      auth,
      ...(credential !== undefined && { credential }),
    },
  });
}

async function installAuthOk(
  mcp: FakeMcpServer,
  auth: Record<string, unknown>,
  credential?: object,
) {
  const res = await installAuth(mcp, auth, credential);
  expect(res.statusCode, res.body).toBe(201);
  return (res.json() as { connector: { id: string } }).connector.id;
}

const storedTokens = (connectorId: string) =>
  withOrgScope(orgId, () =>
    k.app.get(Credentials).oauthTokens(orgId, connectorId, { kind: "user", accountId: ownerId }),
  );

describe("authorizationParams (#552) on the authorize request", () => {
  it("manual client: both parameters ride on connect, the refresh token is stored, kept across a refresh and re-issued on reconnect", async () => {
    const { as, mcp } = await googleServers({ clients: [GOOGLE_CLIENT] });
    const id = await installAuthOk(
      mcp,
      manualAuth(as, { authorizationParams: GOOGLE_PARAMS }),
      GOOGLE_CLIENT,
    );

    const url = await connect(id);
    await callback(await approve(url));
    expect(as.authorizeRequests).toHaveLength(1);
    const q = as.authorizeRequests[0] as URLSearchParams;
    expect(q.get("access_type")).toBe("offline");
    expect(q.get("prompt")).toBe("consent");
    // still the kernel's own parameters, before the connector's
    expect(q.get("state")).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(q.get("code_challenge_method")).toBe("S256");
    expect(q.get("code_challenge")).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(q.get("client_id")).toBe(GOOGLE_CLIENT.clientId);
    const keys = [...url.searchParams.keys()];
    expect(keys.indexOf("access_type")).toBeGreaterThan(keys.indexOf("code_challenge_method"));

    const first = await storedTokens(id);
    expect(first?.refresh_token).toEqual(expect.any(String));

    // the access token dies: a tool call refreshes and the stored record keeps a refresh token
    as.revokeAccessTokens();
    const convId = await createConv(req, orgId, await agentFor(id));
    const r = await runTool(convId, 1, "mcp__docs__whoami");
    expect(r).toMatchObject({ content: "you are [REDACTED]", isError: false });
    expect(refreshes(as)).toMatchObject([{ status: 200 }]);
    // the fake server rotates on refresh: the stored refresh token is the one it just issued
    const afterRefresh = (await storedTokens(id))?.refresh_token;
    expect(afterRefresh).toEqual(expect.any(String));
    expect(afterRefresh).not.toBe(first?.refresh_token);
    expect(as.issuedSecrets()).toContain(afterRefresh);

    // reconnect sends the same parameters and gets a fresh refresh token
    const beforeReconnect = (await storedTokens(id))?.refresh_token;
    await connectFully(id);
    expect(as.authorizeRequests).toHaveLength(2);
    expect(as.authorizeRequests[1]?.get("access_type")).toBe("offline");
    expect(as.authorizeRequests[1]?.get("prompt")).toBe("consent");
    const again = (await storedTokens(id))?.refresh_token;
    expect(again).toEqual(expect.any(String));
    expect(again).not.toBe(beforeReconnect);

    // never on a token request: the code exchanges and the refresh carry none of them
    expect(as.tokenRequests.map((t) => t.grantType)).toEqual([
      "authorization_code",
      "refresh_token",
      "authorization_code",
    ]);
    for (const t of as.tokenRequests) {
      expect(t.paramNames).not.toContain("access_type");
      expect(t.paramNames).not.toContain("prompt");
    }
    // neither the authorize URL nor the parameters are logged
    expect(logLines.some((l) => l.includes("access_type"))).toBe(false);
  });

  it("control: without the parameters no refresh token is stored and the dead token asks to reconnect", async () => {
    const { as, mcp } = await googleServers({ clients: [GOOGLE_CLIENT] });
    const id = await installAuthOk(mcp, manualAuth(as), GOOGLE_CLIENT);
    await connectFully(id);
    expect(as.authorizeRequests[0]?.has("access_type")).toBe(false);
    expect(as.authorizeRequests[0]?.has("prompt")).toBe(false);
    expect((await storedTokens(id))?.refresh_token).toBeUndefined();

    as.revokeAccessTokens();
    const convId = await createConv(req, orgId, await agentFor(id));
    const r = await runTool(convId, 1, "mcp__docs__whoami");
    expect(r).toMatchObject({
      isError: true,
      content:
        "The user has not connected Docs. A connect card was shown; ask the user to connect, then retry.",
    });
    expect(ofType(await eventsOf(db, convId), "connection_required")).toHaveLength(1);
    expect(refreshes(as)).toEqual([]);
  });

  it("discovery mcp + DCR: the parameters ride on the discovered endpoint too", async () => {
    const { as, mcp } = await googleServers();
    const id = await installAuthOk(mcp, {
      type: "oauth_code",
      ownership: "personal",
      discovery: "mcp",
      client: "dcr",
      authorizationParams: GOOGLE_PARAMS,
    });
    await connectFully(id);
    const q = as.authorizeRequests[0] as URLSearchParams;
    expect(q.get("access_type")).toBe("offline");
    expect(q.get("prompt")).toBe("consent");
    expect(q.get("resource")).toBe(mcp.url);
    expect((await storedTokens(id))?.refresh_token).toEqual(expect.any(String));
  });
});

describe("authorizationParams (#552) reserved names", () => {
  it("refuses a reserved name in authorizationParams and in a manual authorizationUrl query", async () => {
    const { as, mcp } = await googleServers({ clients: [GOOGLE_CLIENT] });
    const params = await installAuth(
      mcp,
      manualAuth(as, { authorizationParams: { response_mode: "form_post" } }),
      GOOGLE_CLIENT,
    );
    expect(params.statusCode, params.body).toBe(400);
    expect(params.json()).toMatchObject({ error: { code: "validation_failed" } });
    expect(params.body).toContain(
      '\\"response_mode\\" is set by the kernel and cannot be an authorization parameter',
    );

    const query = await installAuth(
      mcp,
      manualAuth(as, { authorizationUrl: `${as.issuer}/authorize?state=fixed` }),
      GOOGLE_CLIENT,
    );
    expect(query.statusCode, query.body).toBe(400);
    expect(query.body).toContain(
      '\\"state\\" is set by the kernel and cannot be an authorization parameter',
    );
    expect(await db.selectFrom("connectors").select("id").execute()).toEqual([]);
  });

  it("a stored row carrying a reserved name cannot override the kernel's parameter", async () => {
    const { as, mcp } = await googleServers({ clients: [GOOGLE_CLIENT] });
    const id = await installAuthOk(
      mcp,
      manualAuth(as, { authorizationParams: GOOGLE_PARAMS }),
      GOOGLE_CLIENT,
    );
    // a row written by older code or by hand
    await db
      .updateTable("connectors")
      .set({
        auth: JSON.stringify(
          manualAuth(as, { authorizationParams: { ...GOOGLE_PARAMS, state: "forged" } }),
        ),
      } as never)
      .where("id", "=", id)
      .execute();
    await connectFully(id);
    const q = as.authorizeRequests[0] as URLSearchParams;
    expect(q.getAll("state")).toHaveLength(1);
    expect(q.get("state")).not.toBe("forged");
    expect(q.get("access_type")).toBe("offline");
    expect(logLines.some((l) => l.includes("oauth authorization parameters skipped"))).toBe(true);
  });
});

describe("http.publicUrl 未配置", () => {
  it("OAuth 连接器创建返回 validation_failed（path auth）", async () => {
    const k2 = await startKernel(
      runConfig(
        { pg: pgc.url, redis: rd.url },
        {
          extensions: [MODEL_FAKE, CONNECTOR],
          extensionPermissions: { autoApprove: true },
          extensionConfig: { "fake-connector": {} },
          roles: ["api"],
          tools: { oauthAllowInsecureLoopback: true },
        },
      ),
      { env: {}, logger: createLogger("error", { write: () => {} }) },
    );
    try {
      const r2 = await session(k2, "owner");
      for (const auth of [
        { type: "oauth_code", ownership: "personal", discovery: "mcp", client: "dcr" },
        {
          type: "oauth_client",
          ownership: "org",
          tokenUrl: "https://as.example.com/token",
        },
      ]) {
        const res = await r2({
          method: "POST",
          url: `/api/v1/orgs/${orgId}/connectors`,
          payload: {
            name: "Docs",
            connector: "fake",
            endpoint: { url: "https://mcp.example.com/mcp" },
            auth,
            ...(auth.type === "oauth_client" && {
              credential: { clientId: "a", clientSecret: "b" },
            }),
          },
        });
        expect(res.statusCode, res.body).toBe(400);
        const err = (
          res.json() as { error: { code: string; details: { path: string; message: string }[] } }
        ).error;
        expect(err.code).toBe("validation_failed");
        expect(err.details[0]?.path).toBe("auth");
        expect(err.details[0]?.message).toContain("http.publicUrl");
      }
    } finally {
      await k2.close();
    }
  });
});
