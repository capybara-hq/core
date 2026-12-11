import { fileURLToPath } from "node:url";
import {
  FakeMcpRpcError,
  type FakeMcpServer,
  type FakeMcpServerOptions,
  fakeExtensionEntry,
  startFakeMcpServer,
  startFakeOpenApiServer,
  startTestPostgres,
  startTestRedis,
  type TestContainer,
} from "@capybara-hq/testing";
import sharp from "sharp";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConversationEvent } from "../../src/conversations/events.js";
import { type KernelSchemaDb, kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { createLogger } from "../../src/log.js";
import { ConnectorReferences } from "../../src/tools/connector-references.js";
import { loadToolSpec } from "../../src/tools/specs.js";
import { truncateTables } from "../helpers/db.js";
import { onlyBuiltins } from "../helpers/disabled-tools.js";
import { accountsFor } from "../helpers/identity.js";
import { MODEL_FAKE } from "../helpers/model-plugins.js";
import {
  createConv,
  createOrgWithProviders,
  enableConnectorExtensions,
  eventsOf,
  PW,
  postMessage,
  type Req,
  runConfig,
  session,
  startKernel,
  type TestKernel,
  waitFor,
  waitForEvent,
  waitForTerminal,
} from "../helpers/runs.js";

/**
 * The kernel's connector flow end to end on the core fake `fake-connector` (an MCP client for
 * startFakeMcpServer; the same flow on the real connector-mcp is that plugin's
 * `test/kernel/mcp-e2e.test.ts`). Task 11：connector-mcp 端到端。安装 MCP 连接器（bearer，组织凭据）→ agent 调用只读工具直接执行、
 * destructive 工具触发审批；resources 的两个内核工具；超时由内核管线截断。
 *
 * Review Focus 3：假 MCP 服务把收到的 Authorization 头回显到结果、错误、JSON-RPC 错误与 HTTP 错误正文里，
 * token 原文不得出现在会话事件、工具输出存档、审计、内核日志与 HTTP 响应中（日志与结果里是 `[REDACTED]`）。
 */

/** The core fake connector (an MCP client for startFakeMcpServer), kind `fake`. */
const CONNECTOR = fakeExtensionEntry("fake-connector");
/** The core fake OpenAPI-style connector, kind `openapi` (credentials only to its `baseUrl`). */
const OPENAPI = fakeExtensionEntry("fake-openapi");
/** The object store an image a connector returns is stored in (tool result images design §2). */
const MEM_STORE = fileURLToPath(new URL("../fixtures/plugins/mem-store/index.ts", import.meta.url));
/** A 4×3 PNG an MCP tool returns as image content. */
let SHOT_PNG = "";

const TOKEN = "mcp-org-token-7f3a9c1e5b2d4086";

let pgc: TestContainer;
let rd: TestContainer;
let k: TestKernel;
let raw: ReturnType<typeof createDb>;
let db: KernelSchemaDb;
let mcp: FakeMcpServer;
let req: Req;
let orgId: string;
const logLines: string[] = [];
/** 测试里拿到的全部 HTTP 响应正文。 */
const httpBodies: string[] = [];

const ofType = <T extends ConversationEvent["type"]>(evs: ConversationEvent[], type: T) =>
  evs.filter((e): e is Extract<ConversationEvent, { type: T }> => e.type === type);

let slowResponseGate: Promise<void> | undefined;

beforeAll(async () => {
  [pgc, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
  SHOT_PNG = (
    await sharp({ create: { width: 4, height: 3, channels: 3, background: "#08f" } })
      .png()
      .toBuffer()
  ).toString("base64");
  mcp = await startFakeMcpServer({
    requireBearer: TOKEN,
    tools: [
      {
        name: "screenshot",
        description: "Returns a screenshot",
        annotations: { readOnlyHint: true },
        handler: () => ({
          content: [
            { type: "text", text: "shot" },
            { type: "image", mimeType: "image/png", data: SHOT_PNG },
          ],
        }),
      },
      {
        name: "search",
        description: "Search the docs",
        inputSchema: { type: "object", properties: { q: { type: "string" } }, required: ["q"] },
        annotations: { readOnlyHint: true },
        handler: ({ args, headers }) => ({
          content: [{ type: "text", text: `results for ${args.q}; auth=${headers.authorization}` }],
        }),
      },
      {
        name: "leak_error",
        description: "Fails and echoes the auth header",
        annotations: { readOnlyHint: true },
        handler: ({ headers }) => ({
          content: [{ type: "text", text: `denied for ${headers.authorization}` }],
          isError: true,
        }),
      },
      {
        name: "rpc_error",
        description: "JSON-RPC error echoing the auth header",
        annotations: { readOnlyHint: true },
        handler: ({ headers }) => {
          throw new FakeMcpRpcError(-32600, `bad token ${headers.authorization}`);
        },
      },
      {
        name: "gateway",
        description: "The gateway in front of the server fails",
        annotations: { readOnlyHint: true },
      },
      {
        name: "huge",
        description: "Returns a huge result",
        annotations: { readOnlyHint: true },
        handler: ({ headers }) => ({
          content: [
            { type: "text", text: `${"x".repeat(60_000)} tail auth=${headers.authorization}` },
          ],
        }),
      },
      {
        name: "slow",
        description: "Waits for the test to release its response",
        annotations: { readOnlyHint: true },
        handler: async () => {
          await slowResponseGate;
          return { content: [{ type: "text", text: "late" }] };
        },
      },
      {
        name: "delete_doc",
        description: "Delete a document",
        inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
        annotations: { destructiveHint: true },
        handler: ({ args }) => ({ content: [{ type: "text", text: `deleted ${args.id}` }] }),
      },
    ],
    resources: [
      { uri: "docs://handbook", name: "Handbook", mimeType: "text/markdown", text: "# Handbook" },
    ],
    intercept: (r) => {
      const params = (r.body as { params?: { name?: string } } | undefined)?.params;
      return r.method === "tools/call" && params?.name === "gateway"
        ? { status: 502, body: `gateway saw ${r.headers.authorization}` }
        : undefined;
    },
  });
  const logger = createLogger("info", { write: (l) => logLines.push(l) });
  k = await startKernel(
    runConfig(
      { pg: pgc.url, redis: rd.url },
      {
        extensions: [MODEL_FAKE, CONNECTOR, OPENAPI, MEM_STORE],
        extensionPermissions: { autoApprove: true },
        // 假服务在 127.0.0.1 上跑 http：测试打开本机 http（默认关闭）
        extensionConfig: { "fake-connector": {} },
        roles: ["api", "worker"],
        tools: { timeoutMs: 2_000 },
      },
    ),
    { env: {}, logger },
  );
  raw = createDb(pgc.url, 5);
  db = kernelDb(raw);
});

afterAll(async () => {
  await k?.close();
  await mcp?.stop();
  await raw?.destroy();
  await Promise.all([pgc?.stop(), rd?.stop()]);
});

beforeEach(async () => {
  await truncateTables(raw, "capybara.accounts, capybara.orgs, capybara.audit_events");
  await accountsFor(db).createLocal({ login: "owner", password: PW, displayName: "O" });
  req = await session(k, "owner");
  orgId = await createOrgWithProviders(k, req);
  await enableConnectorExtensions(k, orgId);
});

async function call(opts: Parameters<Req>[0]) {
  const res = await req(opts);
  httpBodies.push(res.body);
  return res;
}

async function installConnector(): Promise<{ connectorId: string; body: Record<string, unknown> }> {
  const res = await call({
    method: "POST",
    url: `/api/v1/orgs/${orgId}/connectors`,
    payload: {
      name: "Docs",
      slug: "docs",
      connector: "fake",
      endpoint: { url: mcp.url },
      auth: { type: "bearer", ownership: "org" },
      credential: { token: TOKEN },
    },
  });
  expect(res.statusCode, res.body).toBe(201);
  const body = res.json() as { connector: { id: string } };
  return { connectorId: body.connector.id, body: body as unknown as Record<string, unknown> };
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

/** 发一条 `tool:` 指令并等第 n 个终态，返回该 run 的 tool_result。 */
async function runTool(convId: string, n: number, key: string, input: unknown) {
  await postMessage(req, orgId, convId, `tool:${key}:${JSON.stringify(input)}`);
  await waitForTerminal(db, convId, n, 20_000);
  const results = ofType(await eventsOf(db, convId), "tool_result");
  const r = results.at(-1);
  expect(r?.payload.toolKey).toBe(key);
  return r?.payload as NonNullable<typeof r>["payload"];
}

describe("connector end to end (fake-connector)", () => {
  it("安装：工具快照带注解推导的默认策略，resources 工具默认 allow", async () => {
    const { body } = await installConnector();
    const tools = (
      body.connector as { tools: { name: string; key: string; defaultPolicy: string }[] }
    ).tools;
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    expect(byName.search?.defaultPolicy).toBe("allow");
    expect(byName.delete_doc?.defaultPolicy).toBe("ask");
    expect(byName.list_resources).toMatchObject({
      key: "mcp__docs__list_resources",
      defaultPolicy: "allow",
    });
    expect(byName.read_resource).toMatchObject({
      key: "mcp__docs__read_resource",
      defaultPolicy: "allow",
    });
  });

  it("连接器自带同名工具时它优先；刷新时服务不再支持 resources → 两个工具被移除", async () => {
    const opts: FakeMcpServerOptions = {
      tools: [{ name: "list_resources", description: "Server's own listing" }],
      resources: [],
    };
    const srv = await startFakeMcpServer(opts);
    try {
      const res = await call({
        method: "POST",
        url: `/api/v1/orgs/${orgId}/connectors`,
        payload: {
          name: "Files",
          slug: "files",
          connector: "fake",
          endpoint: { url: srv.url },
          auth: { type: "none" },
        },
      });
      expect(res.statusCode, res.body).toBe(201);
      const body = res.json() as {
        connector: { id: string; tools: { name: string; source: string; description: string }[] };
        issues: { name: string; reason: string }[];
      };
      expect(body.connector.tools.map((t) => [t.name, t.source])).toEqual([
        ["list_resources", "connector"],
        ["read_resource", "resources"],
      ]);
      expect(body.issues).toEqual([
        {
          name: "list_resources",
          reason:
            "The connector has its own tool named list_resources; the built-in resource tool is not added",
        },
      ]);

      delete opts.resources;
      const r2 = await call({
        method: "POST",
        url: `/api/v1/orgs/${orgId}/connectors/${body.connector.id}/refresh`,
      });
      expect(r2.statusCode, r2.body).toBe(200);
      const after = r2.json() as {
        connector: { tools: { name: string; status: string; missing: boolean }[] };
        changes: { removed: string[] };
      };
      expect(after.changes.removed).toEqual(["read_resource"]);
      // 消失的工具停用并标记（漂移检测，Task 17），不删除
      expect(after.connector.tools.map((t) => [t.name, t.status, t.missing])).toEqual([
        ["list_resources", "enabled", false],
        ["read_resource", "disabled", true],
      ]);
    } finally {
      await srv.stop();
    }
  });

  it("刷新时 resources 工具被连接器同名工具取代 → 来源改为 connector，默认策略按注解重新推导", async () => {
    const opts: FakeMcpServerOptions = { tools: [], resources: [] };
    const srv = await startFakeMcpServer(opts);
    try {
      const res = await call({
        method: "POST",
        url: `/api/v1/orgs/${orgId}/connectors`,
        payload: {
          name: "Notes",
          slug: "notes",
          connector: "fake",
          endpoint: { url: srv.url },
          auth: { type: "none" },
        },
      });
      expect(res.statusCode, res.body).toBe(201);
      type Tool = { name: string; source: string; defaultPolicy: string };
      const app = (res.json() as { connector: { id: string; tools: Tool[] } }).connector;
      expect(app.tools.find((t) => t.name === "list_resources")).toMatchObject({
        source: "resources",
        defaultPolicy: "allow",
      });

      // 服务新增了自己的 list_resources（无注解）
      opts.tools.push({ name: "list_resources", description: "Server's own listing" });
      const r2 = await call({
        method: "POST",
        url: `/api/v1/orgs/${orgId}/connectors/${app.id}/refresh`,
      });
      expect(r2.statusCode, r2.body).toBe(200);
      type Pending = Tool & { status: string; pending: { source: string } | null };
      const after = r2.json() as {
        connector: { tools: Pending[] };
        changes: { changed: string[] };
      };
      expect(after.changes.changed).toEqual(["list_resources"]);
      // 换了来源也是定义变化：待复核（Task 17），复核通过后才采用连接器的工具
      expect(after.connector.tools.find((t) => t.name === "list_resources")).toMatchObject({
        source: "resources",
        status: "pending_review",
        pending: { source: "connector" },
      });
      const approved = await call({
        method: "POST",
        url: `/api/v1/orgs/${orgId}/connectors/${app.id}/tools/list_resources/review`,
        payload: { action: "approve" },
      });
      expect(approved.statusCode, approved.body).toBe(200);
      const reviewed = (approved.json() as { connector: { tools: Pending[] } }).connector;
      expect(reviewed.tools.find((t) => t.name === "list_resources")).toMatchObject({
        source: "connector",
        status: "enabled",
        defaultPolicy: "ask",
      });
      // 未换来源的 read_resource 不受影响
      expect(reviewed.tools.find((t) => t.name === "read_resource")).toMatchObject({
        source: "resources",
        defaultPolicy: "allow",
      });
    } finally {
      await srv.stop();
    }
  });

  it("runs read-only tools and resources, times out a pending call, and redacts credentials", async () => {
    const { connectorId } = await installConnector();
    const agentId = await agentFor(connectorId);
    const convId = await createConv(req, orgId, agentId);

    const search = await runTool(convId, 1, "mcp__docs__search", { q: "cats" });
    expect(search).toMatchObject({ content: "results for cats; auth=[REDACTED]", isError: false });
    // 假服务确实收到并回显了 token（否则打码断言没有意义）
    expect(mcp.calls.find((c) => c.name === "search")?.headers.authorization).toBe(
      `Bearer ${TOKEN}`,
    );

    const leak = await runTool(convId, 2, "mcp__docs__leak_error", {});
    expect(leak).toMatchObject({ content: "denied for [REDACTED]", isError: true });

    const rpc = await runTool(convId, 3, "mcp__docs__rpc_error", {});
    // The connector's own error text (fake-connector's wording), with the echoed token redacted
    expect(rpc).toMatchObject({
      content:
        "The connector returned an error: bad token [REDACTED]; check the arguments and retry.",
      isError: true,
    });

    const gw = await runTool(convId, 4, "mcp__docs__gateway", {});
    expect(gw).toMatchObject({
      content: "The connector's server responded with HTTP 502; retry later.",
      isError: true,
    });
    const failLog = logLines.find((l) => l.includes("fake-connector request failed"));
    expect(failLog).toContain("gateway saw [REDACTED]");

    const huge = await runTool(convId, 5, "mcp__docs__huge", {});
    expect(huge.outputId).toEqual(expect.any(String));
    const archived = await db
      .selectFrom("tool_outputs")
      .select("content")
      .where("id", "=", huge.outputId as string)
      .executeTakeFirstOrThrow();
    expect(archived.content.endsWith("tail auth=[REDACTED]")).toBe(true);

    const list = await runTool(convId, 6, "mcp__docs__list_resources", {});
    expect(list.isError).toBe(false);
    expect(JSON.parse(list.content)).toEqual([
      { uri: "docs://handbook", name: "Handbook", mimeType: "text/markdown" },
    ]);
    const read = await runTool(convId, 7, "mcp__docs__read_resource", { uri: "docs://handbook" });
    expect(read).toMatchObject({ content: "# Handbook", isError: false });

    const callCount = mcp.calls.length;
    let releaseSlowResponse!: () => void;
    slowResponseGate = new Promise<void>((resolve) => {
      releaseSlowResponse = resolve;
    });
    try {
      // The timeout result must be recorded while the server is still holding its response.
      const slow = await runTool(convId, 8, "mcp__docs__slow", {});
      expect(mcp.calls.slice(callCount).map((call) => call.name)).toEqual(["slow"]);
      expect(slow.content).toMatch(/^Tool mcp__docs__slow timed out after 2s\./);
      expect(slow.isError).toBe(true);
    } finally {
      releaseSlowResponse();
      slowResponseGate = undefined;
    }

    // 没有审批：只读工具与 resources 工具都直接执行
    const evs = await eventsOf(db, convId);
    expect(ofType(evs, "approval_requested")).toEqual([]);

    // 事件（含模型回复里转述的结果）、工具输出存档、审计、日志、HTTP 响应都不含 token 原文
    const eventsRes = await call({
      method: "GET",
      url: `/api/v1/orgs/${orgId}/conversations/${convId}/events`,
    });
    expect(eventsRes.statusCode).toBe(200);
    await call({ method: "GET", url: `/api/v1/orgs/${orgId}/connectors/${connectorId}` });
    const audits = await db.selectFrom("audit_events").selectAll().execute();
    const outputs = await db.selectFrom("tool_outputs").select("content").execute();
    const haystacks: [string, string][] = [
      ["events", JSON.stringify(evs)],
      ["tool_outputs", JSON.stringify(outputs)],
      ["audit_events", JSON.stringify(audits)],
      ["logs", logLines.join("\n")],
      ["http", httpBodies.join("\n")],
    ];
    for (const [where, text] of haystacks) {
      expect(text.includes(TOKEN), `token leaked into ${where}`).toBe(false);
    }
    expect(JSON.stringify(evs)).toContain("[REDACTED]");
    expect(logLines.join("\n")).toContain("[REDACTED]");
  });

  it("an image the connector returns is stored and named like any tool's (tool result images §2)", async () => {
    const { connectorId } = await installConnector();
    const agentId = await agentFor(connectorId);
    const convId = await createConv(req, orgId, agentId);
    const r = await runTool(convId, 1, "mcp__docs__screenshot", {});
    expect(r.isError, r.content).toBe(false);
    const id = r.media?.[0]?.attachmentId as string;
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    const bytes = Buffer.from(SHOT_PNG, "base64").length;
    expect(r.content).toBe(`shot\n[Image (image/png, ${bytes} B, 4×3), file_id ${id}]`);
    expect(r.media).toEqual([
      { attachmentId: id, name: "screenshot.png", mediaType: "image/png", size: bytes },
    ]);
    const row = await db
      .selectFrom("attachments")
      .select(["conversation_id", "purpose"])
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    expect(row).toEqual({ conversation_id: convId, purpose: "read" });
  });

  it("destructive 工具触发审批：批准前不执行，批准后执行一次", async () => {
    const { connectorId } = await installConnector();
    const agentId = await agentFor(connectorId);
    const convId = await createConv(req, orgId, agentId);
    const before = mcp.calls.filter((c) => c.name === "delete_doc").length;

    await postMessage(req, orgId, convId, 'tool:mcp__docs__delete_doc:{"id":"42"}');
    const asked = (await waitForEvent(
      db,
      convId,
      (e) => e.type === "approval_requested",
      15_000,
      "approval_requested",
    )) as Extract<ConversationEvent, { type: "approval_requested" }>;
    expect(asked.payload.toolKey).toBe("mcp__docs__delete_doc");
    await waitFor(
      async () =>
        (
          await db
            .selectFrom("runs")
            .select("status")
            .where("id", "=", asked.runId as string)
            .executeTakeFirst()
        )?.status === "waiting",
      10_000,
      "run waiting",
    );
    expect(mcp.calls.filter((c) => c.name === "delete_doc").length).toBe(before);

    const ok = await call({
      method: "POST",
      url: `/api/v1/orgs/${orgId}/approvals/${asked.payload.approvalId}/decision`,
      payload: { decision: "approve" },
    });
    expect(ok.statusCode, ok.body).toBe(200);
    await waitForTerminal(db, convId, 1, 20_000);
    const results = ofType(await eventsOf(db, convId), "tool_result");
    expect(results.map((r) => r.payload)).toMatchObject([
      { toolKey: "mcp__docs__delete_doc", content: "deleted 42", isError: false },
    ]);
    expect(mcp.calls.filter((c) => c.name === "delete_doc").length).toBe(before + 1);
  });

  it("刷新改了工具定义之后，早先 model_call 用过的定义仍可按指纹取回（请求可还原）", async () => {
    const opts: FakeMcpServerOptions = {
      tools: [
        {
          name: "lookup",
          description: "Look up v1",
          annotations: { readOnlyHint: true },
          handler: () => ({ content: [{ type: "text", text: "found" }] }),
        },
      ],
    };
    const srv = await startFakeMcpServer(opts);
    try {
      const res = await call({
        method: "POST",
        url: `/api/v1/orgs/${orgId}/connectors`,
        payload: {
          name: "Kb",
          slug: "kb",
          connector: "fake",
          endpoint: { url: srv.url },
          auth: { type: "none" },
        },
      });
      expect(res.statusCode, res.body).toBe(201);
      const connectorId = (res.json() as { connector: { id: string } }).connector.id;
      const agentId = await agentFor(connectorId);
      const convId = await createConv(req, orgId, agentId);
      await runTool(convId, 1, "mcp__kb__lookup", {});
      const firstCall = ofType(await eventsOf(db, convId), "model_call")[0];
      const used = firstCall?.payload.request.tools?.find((t) => t.key === "mcp__kb__lookup");
      expect(used).toBeDefined();
      const oldHash = used?.specHash as string;

      (opts.tools[0] as { description: string }).description = "Look up v2";
      const r2 = await call({
        method: "POST",
        url: `/api/v1/orgs/${orgId}/connectors/${connectorId}/refresh`,
      });
      expect(r2.statusCode, r2.body).toBe(200);
      type T = { name: string; specHash: string; pending: { specHash: string } | null };
      const after = (r2.json() as { connector: { tools: T[] } }).connector;
      // 变化的定义待复核（Task 17）：新定义的指纹在 pending 里
      const newHash = after.tools.find((t) => t.name === "lookup")?.pending?.specHash as string;
      expect(newHash).not.toBe(oldHash);

      expect(await loadToolSpec(db, oldHash)).toMatchObject({
        name: "lookup",
        description: "Look up v1",
      });
      // 安装 / 刷新（含待复核的新定义）时也写入：新定义在任何模型请求之前就可按指纹取回
      expect(await loadToolSpec(db, newHash)).toMatchObject({ description: "Look up v2" });
    } finally {
      await srv.stop();
    }
  });
});

// Connector credential references (plan task 3.2d): connector code gets a one-use reference from
// `auth()`; ctx.net claims it for the connector's plugin and the endpoint's credential origin and
// attaches the credential. The leak checks above run through the same path.
describe("connector credential references", () => {
  const KEY = "pet-key-canary-3e8a51f0";
  /** fake-openapi's document: one listing and one call the server answers 404 echoing the key. */
  const petDoc = () => ({
    securitySchemes: { apiKey: { type: "api_key", in: "query", name: "api_key" } },
    operations: [
      { name: "listPets", method: "GET", path: "/pets", annotations: { readOnlyHint: true } },
      { name: "getPet", method: "GET", path: "/pets/999", annotations: { readOnlyHint: true } },
    ],
  });

  async function installPets(endpoint: Record<string, unknown>): Promise<string> {
    const res = await call({
      method: "POST",
      url: `/api/v1/orgs/${orgId}/connectors`,
      payload: {
        name: "Pets",
        slug: "pets",
        connector: "openapi",
        endpoint,
        auth: { type: "api_key", in: "query", name: "api_key", ownership: "org" },
        credential: { token: KEY },
      },
    });
    expect(res.statusCode, res.body).toBe(201);
    return (res.json() as { connector: { id: string } }).connector.id;
  }

  it("a bearer tool call: each request gets its own reference, bound to the plugin and origin", async () => {
    const references = k.app.get(ConnectorReferences);
    const issued = vi.spyOn(references, "issue");
    const claimed = vi.spyOn(references, "claim");
    try {
      const { connectorId } = await installConnector();
      issued.mockClear();
      claimed.mockClear();
      const before = mcp.requests.length;
      const convId = await createConv(req, orgId, await agentFor(connectorId));
      const r = await runTool(convId, 1, "mcp__docs__search", { q: "refs" });
      expect(r?.isError).toBe(false);
      // every request of the session (the JSON-RPC POSTs and the optional SSE GET)
      const sent = mcp.requests.slice(before);
      expect(sent.length).toBeGreaterThan(0);
      expect(sent.every((x) => x.headers.authorization === `Bearer ${TOKEN}`)).toBe(true);
      // one reference per request, each claimed once by fake-connector for the MCP origin
      expect(issued.mock.calls.map(([a]) => [a.plugin, a.orgId, a.origins])).toEqual(
        sent.map(() => ["fake-connector", orgId, [new URL(mcp.url).origin]]),
      );
      const refs = issued.mock.results.map((x) => x.value as string);
      expect(new Set(refs).size).toBe(refs.length);
      expect(claimed.mock.calls.map(([a]) => [a.plugin, a.ref])).toEqual(
        refs.map((ref) => ["fake-connector", ref]),
      );
      // the refresh (drift listing) goes through the same references
      const refreshed = await call({
        method: "POST",
        url: `/api/v1/orgs/${orgId}/connectors/${connectorId}/refresh`,
      });
      expect(refreshed.statusCode, refreshed.body).toBe(200);
    } finally {
      issued.mockRestore();
      claimed.mockRestore();
    }
  });

  it("an API key in the query reaches the server and its reflection is redacted", async () => {
    const api = await startFakeOpenApiServer({
      apiKey: KEY,
      apiKeyIn: "query",
      echoKey: true,
      spec: petDoc,
    });
    try {
      const connectorId = await installPets({ specUrl: api.specUrl, baseUrl: `${api.url}/v1` });
      const convId = await createConv(req, orgId, await agentFor(connectorId));
      const listed = await runTool(convId, 1, "mcp__pets__listPets", {});
      expect(listed?.isError).toBe(false);
      const calls = api.requests.filter((x) => x.path.startsWith("/v1/"));
      expect(calls.map((x) => new URLSearchParams(x.query).get("api_key"))).toEqual([KEY]);
      // the server answers 404 with the key it received: the model never sees it
      const missing = await runTool(convId, 2, "mcp__pets__getPet", {});
      expect(missing?.isError).toBe(true);
      expect(JSON.stringify(missing)).not.toContain(KEY);
      expect(JSON.stringify(missing)).toContain("[REDACTED]");
      expect(JSON.stringify(await eventsOf(db, convId))).not.toContain(KEY);
      expect(logLines.join("\n")).not.toContain(KEY);
    } finally {
      await api.stop();
    }
  });

  it("credentials with no credential origin set: an actionable error, nothing sent", async () => {
    const api = await startFakeOpenApiServer({ apiKey: KEY, apiKeyIn: "query", spec: petDoc });
    try {
      // baseUrl unset: the document's own server would get the request, but it is no credential
      // origin (only the reviewed baseUrl field is)
      const connectorId = await installPets({ specUrl: api.specUrl });
      const convId = await createConv(req, orgId, await agentFor(connectorId));
      const r = await runTool(convId, 1, "mcp__pets__listPets", {});
      expect(r).toMatchObject({
        isError: true,
        content:
          "This connection has credentials but its endpoint sets no credential origin: set baseUrl.",
      });
      expect(api.requests.filter((x) => x.path.startsWith("/v1/"))).toEqual([]);
    } finally {
      await api.stop();
    }
  });
});
