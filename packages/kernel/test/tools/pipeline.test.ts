import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import {
  type Connector,
  type ConnectorOpenArgs,
  type ContentBlock,
  credentialOrigin,
  type ToolCallContext,
  ToolError,
  type ToolHandler,
  type ToolResult,
  type ToolSpec,
  type UiOpen,
} from "@capybara-hq/plugin-sdk";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { Redis } from "ioredis";
import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { AgentDefinition } from "../../src/agents/definition.js";
import { type KernelConfig, KernelConfigSchema } from "../../src/config/schema.js";
import type { EventLog } from "../../src/conversations/event-log.js";
import type { ConversationEvent } from "../../src/conversations/events.js";
import { createBus, createBusSubscriber } from "../../src/ctx/bus.js";
import type { KernelSchemaDb } from "../../src/db/kernel-schema.js";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import { HookRegistry } from "../../src/extensions/hooks.js";
import {
  ExtensionUnloadedError,
  InflightTracker,
  PLUGIN_UNLOADED_TOOL_ERROR,
  PLUGIN_WITHDRAWN_TOOL_ERROR,
  RegistrationWithdrawnError,
} from "../../src/extensions/inflight.js";
import { sha256Hex } from "../../src/identity/hash.js";
import { LockService } from "../../src/infra/lock/lock.service.js";
import { createLogger } from "../../src/log.js";
import { UNKNOWN_RESULT_TEXT } from "../../src/runtime/context/pairing.js";
import type { HookRunner } from "../../src/runtime/hook-calls.js";
import { assistantIdemKey, modelCallIdemKey } from "../../src/runtime/model-call.js";
import type { Breaker } from "../../src/tools/breaker.js";
import { notLoadedText, toolSearchTool } from "../../src/tools/builtins/tool-search.js";
import { callScopeOf, whileDeviceStarting } from "../../src/tools/call-scope.js";
import { ConnectorDisabled } from "../../src/tools/connector-disabled.js";
import { ConnectorReferences } from "../../src/tools/connector-references.js";
import { type ConnectorAuth, CredentialMissing } from "../../src/tools/credentials.js";
import type { ToolOutputs } from "../../src/tools/outputs.js";
import {
  type DecidePolicy,
  deviceStartingTimeoutText,
  hookDeniedText,
  RUN_STOPPED_DURING_TEXT,
  RUN_STOPPED_TEXT,
  type ToolPipeline,
  type ToolStepContext,
  toolIdempotencyKey,
} from "../../src/tools/pipeline.js";
import {
  type BuiltinHandler,
  type ResolvedTool,
  specHash,
  ToolRegistry,
  type UnavailableTool,
} from "../../src/tools/registry.js";
import { validateInput } from "../../src/tools/validate.js";
import { eventLogFor, legacyDbFor } from "../helpers/conversations.js";
import { truncateTables } from "../helpers/db.js";
import { builtinsOff, noRowsDb } from "../helpers/disabled-tools.js";
import { enableExtensions, eventsOf } from "../helpers/runs.js";
import { webCaller } from "../helpers/step-context.js";
import { seedConnector, seedConversation } from "../helpers/tool-fixtures.js";
import {
  approvalsFor,
  breakerFor,
  outputsFor,
  type PipelineTestDeps,
  pipelineFor,
  questionsFor,
} from "../helpers/tools.js";

let pgc: TestContainer;
let rd: TestContainer;
let raw: ReturnType<typeof createDb>;
let db: KernelSchemaDb;
let redis: Redis;
let sub: ReturnType<typeof createBusSubscriber>;
let eventLog: EventLog;
let outputs: ToolOutputs;
let breaker: Breaker;
let toolsCfg: Partial<KernelConfig["tools"]> = {};
const silent = createLogger("error", { write: () => {} });

const base = KernelConfigSchema.parse({
  db: { url: "postgres://x/y" },
  redis: { url: "redis://x" },
  masterKey: Buffer.alloc(32, 7).toString("base64"),
});
const config = (): KernelConfig => ({ ...base, tools: { ...base.tools, ...toolsCfg } });

const agent: AgentDefinition = {
  name: "Helper",
  avatarUrl: null,
  instructions: "Be helpful.",
  model: { provider: "stub", model: "s-1" },
  fallback: null,
  modelParams: {},
  fallbackParams: {},
  disabledSkills: [],
  disabledTools: builtinsOff(),
  toolPolicies: {},
};

// ---- 测试用工具：插件工具（处理函数在 handlers 里）与连接器工具（经 test 连接器） ----

const ECHO_SCHEMA = {
  type: "object",
  properties: { text: { type: "string" } },
  required: ["text"],
  additionalProperties: false,
};

const pluginSpec = (name: string, inputSchema: Record<string, unknown> = { type: "object" }) =>
  ({ name, description: `${name} tool.`, inputSchema }) satisfies ToolSpec;

function pluginTool(
  name: string,
  policy: ResolvedTool["defaultPolicy"] = "allow",
  schema?: Record<string, unknown>,
): ResolvedTool {
  const spec = pluginSpec(name, schema);
  return {
    key: `plugin__probe__${name}`,
    source: { kind: "plugin", plugin: "probe", name },
    spec,
    specHash: specHash(spec),
    defaultPolicy: policy,
  };
}

function appTool(slug: string, connectorId: string, name: string): ResolvedTool {
  const spec = pluginSpec(name);
  return {
    key: `mcp__${slug}__${name}`,
    source: { kind: "connector", connectorId, name },
    spec,
    specHash: specHash(spec),
    defaultPolicy: "allow",
  };
}

/** 连接器工具的快照行（执行时策略判定会实时重读 connector_tools）。 */
async function seedAppTool(id: string, name: string): Promise<void> {
  const spec = pluginSpec(name);
  await sql`INSERT INTO capybara.connector_tools (connector_id, name, spec, spec_hash, status, default_policy)
    VALUES (${id}, ${name}, ${JSON.stringify(spec)}::jsonb, ${specHash(spec)}, 'enabled', 'allow')`.execute(
    raw,
  );
}

/** 插件处理函数调用记录（工具名 → 调用参数列表）。 */
let handlerCalls: Record<string, unknown[]> = {};
let handlers: Record<string, ToolHandler> = {};
const record = (name: string, input: unknown) => {
  handlerCalls[name] = [...(handlerCalls[name] ?? []), input];
};

/** test 连接器：行为由 connCall 决定；记录打开 / 关闭 / 调用次数与收到的 signal。 */
let connCall: (name: string, input: unknown, signal: AbortSignal) => Promise<ToolResult>;
const conn = {
  opened: 0,
  closed: 0,
  calls: 0,
  signals: [] as AbortSignal[],
  /** 每次 callTool 收到的第 4 个参数（内核传已复核的定义）。 */
  ctxs: [] as unknown[],
};
/** 最近一次 open 的参数（测试里由 connCall 调用 onToolsChanged）。 */
let lastOpen: ConnectorOpenArgs | undefined;
/** 管线收到的「工具清单变了」通知（orgId, connectorId）。 */
let toolsChanged: [string, string][] = [];
const testConnector: Connector = {
  kind: "test",
  // `url` (when set) is where its credential may go: the refresh cases below use one
  endpointSchema: z.object({ url: credentialOrigin(z.url()).optional() }),
  async open(args) {
    conn.opened++;
    lastOpen = args;
    return {
      async listTools() {
        return [];
      },
      async callTool(name, input, signal, ctx) {
        conn.calls++;
        conn.signals.push(signal);
        conn.ctxs.push(ctx);
        await args.auth();
        return connCall(name, input, signal);
      },
      async close() {
        conn.closed++;
      },
    };
  },
};

let resolved: ResolvedTool[] = [];
let unavailable: UnavailableTool[] = [];
/** `tools: "all"` 连接器里未启用的工具（不提醒，只在被调用时给原因）。 */
let hidden: UnavailableTool[] = [];
/** forAgent 报告的 ToolSearch 是否生效。 */
let toolSearch = false;
/** 内置工具的处理函数（名字 → 处理函数）。 */
let builtinHandlers: Record<string, BuiltinHandler> = {};
let decidePolicy: DecidePolicy | undefined;
let afterExecute: ((runId: string, callId: string) => Promise<void>) | undefined;
/** Plugin hooks given to the pipeline (a fake registry). */
let pluginHooks: HookRunner | undefined;
/** The credential the test connection authenticates with; undefined = nothing. */
let credential: { headers: Record<string, string> } | undefined;
/** The pipeline's connector references (a test claims one as the kernel's request path would). */
let references = new ConnectorReferences();
const API = "https://api.docs.example";

/**
 * What a connector's request does on the kernel's request path when the remote answers 401: it
 * claims a reference `auth()` gave it for the endpoint and the kernel observes the 401. Only then
 * does `onUnauthorized` refresh (once per call).
 */
async function refusedWith401(): Promise<void> {
  const { secretRef } = (await lastOpen?.auth()) ?? {};
  if (secretRef === undefined) throw new Error("the connection has no credential reference");
  references
    .claim({ plugin: "test-connector", orgId: seed.orgId, ref: secretRef, url: `${API}/read` })
    .observe?.(401);
}

/** The test connection authenticates with a bearer whose origin is its endpoint's `url`. */
async function withCredential(): Promise<void> {
  credential = { headers: { Authorization: "Bearer test-token" } };
  await sql`UPDATE capybara.connectors SET endpoint = ${JSON.stringify({ url: API })}::jsonb
    WHERE id = ${connectorId}`.execute(raw);
}

/** Runs at the credential boundary (the initial read or the refresh after a 401); may throw. */
let credentialHook:
  | ((at: "injection" | "refresh", orgId: string, connectorId: string) => Promise<void>)
  | undefined;
/** The effective configs the pipeline reads (layering spec A §6); undefined = the helper's default. */
let effective: PipelineTestDeps["effective"];
/** The org tool switches the pipeline reads (layering spec A §7); undefined = none off. */
let switches: PipelineTestDeps["switches"];

const NEEDS_CONFIG_TEXT =
  "This connector needs to be configured by an organization admin before it can be used.";

function pipeline(
  replicas?: PipelineTestDeps["replicas"],
  registry?: PipelineTestDeps["registry"],
): ToolPipeline {
  const deps: PipelineTestDeps = {
    db,
    eventLog,
    registry: registry ?? {
      forAgent: async () => ({ tools: resolved, unavailable, hidden, toolSearch }),
      findEnabledConnector: async (_orgId: string, kind: string) =>
        kind === "test" ? { plugin: "test-connector", connector: testConnector } : undefined,
      handler: (source) =>
        source.kind === "plugin"
          ? handlers[`plugin__${source.plugin}__${source.name}`]
          : source.kind === "builtin"
            ? builtinHandlers[source.name]
            : undefined,
    },
    credentials: {
      async injection(orgId: string, connectorId: string, auth: ConnectorAuth) {
        await credentialHook?.("injection", orgId, connectorId);
        if (auth.type === "none") return credential ?? { headers: {} };
        throw new CredentialMissing(connectorId, auth.ownership);
      },
      async onUnauthorized(orgId: string, connectorId: string) {
        await credentialHook?.("refresh", orgId, connectorId);
      },
    },
    breaker,
    outputs,
    approvals: approvalsFor(db, eventLog, config),
    questions: questionsFor(db, eventLog, config),
    config,
    log: silent,
    panels: { probe: ["panel"] },
    onToolsChanged: (orgId, connectorId) => {
      toolsChanged.push([orgId, connectorId]);
    },
    ...(decidePolicy !== undefined && { decidePolicy }),
    hooks: { ...(afterExecute !== undefined && { afterExecute }) },
    ...(pluginHooks !== undefined && { pluginHooks }),
    ...(effective !== undefined && { effective }),
    ...(switches !== undefined && { switches }),
    ...(replicas !== undefined && { replicas }),
    connectorReferences: references,
  };
  return pipelineFor(deps);
}

beforeAll(async () => {
  [pgc, rd] = await Promise.all([startTestPostgres(), startTestRedis({ shared: true })]);
  await migrate(pgc.url, {
    schema: "capybara",
    dir: fileURLToPath(new URL("../../src/migrations", import.meta.url)),
  });
  raw = createDb(pgc.url, 10);
  db = legacyDbFor(raw);
  redis = new Redis(rd.url);
  sub = createBusSubscriber(() => new Redis(rd.url));
  eventLog = eventLogFor(db, createBus(redis, sub, "kernel"));
  outputs = outputsFor(db, config);
  breaker = breakerFor(redis, config);
});

afterAll(async () => {
  await sub?.close();
  redis?.disconnect();
  await raw?.destroy();
  await Promise.all([pgc?.stop(), rd?.stop()]);
});

let seed: Awaited<ReturnType<typeof seedConversation>>;
let runId: string;
let connectorId: string;

beforeEach(async () => {
  toolsCfg = {};
  toolSearch = false;
  builtinHandlers = {};
  decidePolicy = undefined;
  afterExecute = undefined;
  pluginHooks = undefined;
  credentialHook = undefined;
  credential = undefined;
  references = new ConnectorReferences();
  effective = undefined;
  switches = undefined;
  unavailable = [];
  hidden = [];
  handlerCalls = {};
  toolsChanged = [];
  lastOpen = undefined;
  Object.assign(conn, { opened: 0, closed: 0, calls: 0, signals: [], ctxs: [] });
  connCall = async (name) => ({ content: [{ type: "text", text: `called ${name}` }] });
  await redis.flushdb();
  await truncateTables(raw, "capybara.accounts, capybara.orgs, capybara.audit_events");
  seed = await seedConversation(raw);
  await enableExtensions(raw, seed.orgId, "probe");
  runId = randomUUID();
  connectorId = await seedConnector(raw, seed.orgId, seed.accountId, {
    slug: "docs",
    name: "Docs",
  });
  handlers = {
    plugin__probe__echo: async (input) => {
      record("echo", input);
      return { content: [{ type: "text", text: `echo ${JSON.stringify(input)}` }] };
    },
    plugin__probe__slow: async (input) => {
      record("slow", input);
      return new Promise<ToolResult>(() => {}); // 不响应 signal 的处理函数
    },
    plugin__probe__gated: async (input) => {
      record("gated", input);
      return { content: [{ type: "text", text: "gated ran" }] };
    },
    plugin__probe__banned: async (input) => {
      record("banned", input);
      return { content: [{ type: "text", text: "banned ran" }] };
    },
    plugin__probe__form: async (input) => {
      record("form", input);
      return {
        kind: "input_required",
        form: { title: "t", fields: [{ key: "a", label: "A", schema: { type: "string" } }] },
      };
    },
    plugin__probe__big: async (input) => {
      record("big", input);
      return { content: [{ type: "text", text: "x".repeat(300) }] };
    },
    plugin__probe__ctx: async (_input, ctx: ToolCallContext) => {
      record("ctx", { ...ctx, signal: undefined });
      return { content: [{ type: "text", text: "ok" }] };
    },
    plugin__probe__starting: async (_input, ctx: ToolCallContext) => {
      // stuck while the conversation's device starts (ctx.deviceAccess.ensureService)
      return whileDeviceStarting(ctx, () => new Promise<ToolResult>(() => {}));
    },
    plugin__probe__startingAfterSend: async (_input, ctx: ToolCallContext) => {
      // a request already went to the device service, then a second start hangs
      const scope = callScopeOf(ctx);
      if (scope) scope.reached = true;
      return whileDeviceStarting(ctx, () => new Promise<ToolResult>(() => {}));
    },
    plugin__probe__throws: async () => {
      throw new Error("internal detail with token abc");
    },
    plugin__probe__withdrawn: async () => {
      throw new RegistrationWithdrawnError("probe", "permissions.tools:withdrawn");
    },
    plugin__probe__unloaded: async () => {
      throw new ExtensionUnloadedError("probe");
    },
  };
  resolved = [
    pluginTool("echo", "allow", ECHO_SCHEMA),
    pluginTool("slow"),
    pluginTool("gated", "ask"),
    pluginTool("banned", "deny"),
    pluginTool("form"),
    pluginTool("big"),
    pluginTool("ctx"),
    pluginTool("throws"),
    pluginTool("withdrawn"),
    pluginTool("unloaded"),
    pluginTool("starting"),
    pluginTool("startingAfterSend"),
    appTool("docs", connectorId, "read"),
  ];
  await seedAppTool(connectorId, "read");
});

const stepCtx = (over: Partial<ToolStepContext> = {}): ToolStepContext => ({
  orgId: seed.orgId,
  conversationId: seed.conversationId,
  runId,
  step: 1,
  agentId: seed.agentId,
  agentVersion: 3,
  agent,
  accountId: seed.accountId,
  ...webCaller(seed.accountId),
  signal: new AbortController().signal,
  ...over,
});

type Call = { id: string; name: string; input: unknown };

/** 写一条本步的 assistant_message（带与 model-call 相同的幂等键），内容是这些工具调用。 */
async function assistant(calls: Call[], step = 1): Promise<void> {
  const content: ContentBlock[] = calls.map((c) => ({ type: "tool_call", ...c }));
  await eventLog.append(seed.conversationId, [
    {
      type: "assistant_message",
      runId,
      idemKey: assistantIdemKey(runId, step),
      payload: { step, content, stopReason: "tool_use" },
    },
  ]);
}

/** 审批 / 输入请求引用 runs 行：为当前 runId 插一条 running 运行。 */
async function insertRun(): Promise<void> {
  await db
    .insertInto("runs")
    .values({
      id: runId,
      conversation_id: seed.conversationId,
      status: "running",
      agent_version: 1,
      trigger_account_id: seed.accountId,
      trigger_seq: 0,
    })
    .execute();
}

async function runCalls(calls: Call[], over: Partial<ToolStepContext> = {}) {
  await assistant(calls);
  await pipeline().runStep(stepCtx(over));
  return eventsOf(db, seed.conversationId);
}

const resultsOf = (evs: ConversationEvent[]) =>
  evs.flatMap((e) => (e.type === "tool_result" ? [e.payload] : []));
const startedOf = (evs: ConversationEvent[]) =>
  evs.flatMap((e) => (e.type === "tool_call_started" ? [e.payload] : []));

describe("validateInput", () => {
  it("合法 → null；不合法 → 含全部错误路径与完整 inputSchema 的英文说明", () => {
    const spec = pluginSpec("echo", {
      type: "object",
      properties: {
        text: { type: "string" },
        n: { type: "integer", minimum: 1 },
        mode: { enum: ["a", "b"] },
      },
      required: ["text"],
      additionalProperties: false,
    });
    expect(validateInput("plugin__probe__echo", spec, { text: "hi" })).toBeNull();
    const msg = validateInput("plugin__probe__echo", spec, { n: 0, mode: "c", extra: 1 }) as string;
    expect(msg.startsWith("Invalid arguments for plugin__probe__echo: ")).toBe(true);
    expect(msg).toContain("must have required property 'text'");
    expect(msg).toContain("/n must be >= 1");
    expect(msg).toContain('/mode must be equal to one of the allowed values ["a","b"]');
    expect(msg).toContain("must NOT have additional properties (extra)");
    expect(msg).toContain(`\nInput schema: ${JSON.stringify(spec.inputSchema)}`);
  });

  it("声明 draft-07 $schema 的定义照常校验（ajv 2020，strict: false）", () => {
    const spec = pluginSpec("x", {
      $schema: "http://json-schema.org/draft-07/schema#",
      type: "object",
      properties: { a: { type: "string" } },
      unknownKeyword: true,
    });
    expect(validateInput("x", spec, { a: "s" })).toBeNull();
    expect(validateInput("x", spec, { a: 1 })).toContain("/a must be string");
  });

  describe("连接器工具（连接器来源，不受信任）的 schema", () => {
    const warns = () => {
      const lines: { msg: string; meta: unknown }[] = [];
      return {
        lines,
        log: {
          warn: (msg: string, meta?: unknown) => {
            lines.push({ msg, meta });
          },
        },
      };
    };

    it("编译前去掉 pattern / format（防灾难性回溯与未知格式），同名属性不受影响", () => {
      const spec = pluginSpec("x", {
        type: "object",
        properties: {
          q: { type: "string", pattern: "^(a+)+$" },
          mail: { type: "string", format: "email" },
          pattern: { type: "string" },
        },
        required: ["pattern"],
      });
      const w = warns();
      const opts = { untrusted: true, log: w.log };
      expect(
        validateInput("mcp__app__x", spec, { pattern: "p", q: "b", mail: "nope" }, opts),
      ).toBeNull();
      expect(validateInput("mcp__app__x", spec, { q: "b" }, opts)).toContain(
        "must have required property 'pattern'",
      );
      // 受信任（插件 / 内置）的 schema 照常校验 pattern
      expect(validateInput("mcp__p__x", spec, { pattern: "p", q: "b" })).toContain(
        "/q must match pattern",
      );
    });

    it("patternProperties 按 additionalProperties 语义放宽：额外属性须符合其中某个 schema", () => {
      const spec = pluginSpec("x", {
        type: "object",
        patternProperties: { "^x_": { type: "string" } },
        additionalProperties: false,
      });
      const opts = { untrusted: true };
      expect(validateInput("mcp__app__x", spec, { x_a: "s" }, opts)).toBeNull();
      expect(validateInput("mcp__app__x", spec, { x_a: 1 }, opts)).toContain("/x_a must be string");
    });

    describe("剥离只在正向位置放宽：否定 / 条件 / unevaluated* 位置被剥 → 跳过校验并按缓存键 warn 一次", () => {
      // JSON Schema 的 then 关键字（避开 lint 的 thenable 检查）
      const THEN = "then";
      const NEG = "constraints stripped under not/oneOf/if/then/else";
      const UNEV = "constraints stripped in a schema using unevaluatedProperties/unevaluatedItems";
      const cases: [string, Record<string, unknown>, unknown, string][] = [
        [
          "not",
          { type: "object", properties: { q: { type: "string", not: { pattern: "^a" } } } },
          { q: "b" },
          NEG,
        ],
        [
          "oneOf",
          {
            type: "object",
            properties: {
              q: { oneOf: [{ type: "string", format: "email" }, { type: "string" }] },
            },
          },
          { q: "plain" },
          NEG,
        ],
        [
          "if",
          {
            type: "object",
            if: { properties: { q: { pattern: "^a" } } },
            [THEN]: { required: ["x"] },
            else: { required: ["y"] },
          },
          { q: "b", y: 1 },
          NEG,
        ],
        [
          "then",
          {
            type: "object",
            if: { required: ["k"] },
            [THEN]: { properties: { q: { pattern: "^a" } } },
          },
          { k: 1, q: "a" },
          NEG,
        ],
        [
          "else",
          {
            type: "object",
            if: { required: ["k"] },
            else: { properties: { q: { format: "email" } } },
          },
          { q: "x" },
          NEG,
        ],
        [
          "unevaluatedProperties",
          {
            type: "object",
            patternProperties: { "^x_": { type: "string" } },
            unevaluatedProperties: false,
          },
          { x_a: "s" },
          UNEV,
        ],
        [
          "unevaluatedItems",
          {
            type: "array",
            prefixItems: [{ type: "string", pattern: "^a" }],
            unevaluatedItems: false,
          },
          ["a"],
          UNEV,
        ],
      ];
      for (const [name, schema, input, reason] of cases) {
        it(name, () => {
          const spec = pluginSpec(`neg_${name}`, schema);
          const w = warns();
          const opts = { untrusted: true, log: w.log };
          // 即便参数明显不合 schema 的其余约束也不拦（整个 schema 不校验）
          expect(validateInput(`mcp__app__neg_${name}`, spec, input, opts)).toBeNull();
          expect(validateInput(`mcp__app__neg_${name}`, spec, 42, opts)).toBeNull();
          expect(w.lines).toEqual([
            {
              msg: "tool input schema not validated",
              meta: { toolKey: `mcp__app__neg_${name}`, reason },
            },
          ]);
        });
      }

      it("否定位置没有可剥的约束 → 照常校验；anyOf 里剥离属于正向位置", () => {
        const spec = pluginSpec("pos", {
          type: "object",
          properties: {
            a: { not: { type: "number" } },
            b: { anyOf: [{ type: "string", pattern: "^a" }, { type: "boolean" }] },
          },
        });
        const w = warns();
        const opts = { untrusted: true, log: w.log };
        expect(validateInput("mcp__app__pos", spec, { a: "s", b: "zzz" }, opts)).toBeNull();
        expect(validateInput("mcp__app__pos", spec, { a: 1 }, opts)).toContain(
          "/a must NOT be valid",
        );
        expect(w.lines).toEqual([]);
      });
    });

    it("schema 超过 64 KB 或嵌套超过 32 层 → 跳过校验并记一次 warn（只含 toolKey 与原因）", () => {
      const big = pluginSpec("big", {
        type: "object",
        description: "d".repeat(70_000),
        properties: { a: { type: "string" } },
      });
      let deep: Record<string, unknown> = { type: "string" };
      for (let i = 0; i < 40; i++) deep = { type: "object", properties: { n: deep } };
      const deepSpec = pluginSpec("deep", deep);
      const w = warns();
      const opts = { untrusted: true, log: w.log };
      expect(validateInput("mcp__app__big", big, { a: 1 }, opts)).toBeNull();
      expect(validateInput("mcp__app__big", big, { a: 2 }, opts)).toBeNull();
      expect(validateInput("mcp__app__deep", deepSpec, { n: 1 }, opts)).toBeNull();
      expect(w.lines).toEqual([
        {
          msg: "tool input schema not validated",
          meta: { toolKey: "mcp__app__big", reason: "schema larger than 65536 bytes" },
        },
        {
          msg: "tool input schema not validated",
          meta: { toolKey: "mcp__app__deep", reason: "schema nested deeper than 32 levels" },
        },
      ]);
    });

    it("schema 无法编译 → 不拦截，按缓存键只 warn 一次", () => {
      const spec = pluginSpec("bad", { type: "object", properties: { a: { $ref: "#/nope" } } });
      const w = warns();
      expect(validateInput("mcp__p__bad", spec, { a: 1 }, { log: w.log })).toBeNull();
      expect(validateInput("mcp__p__bad", spec, { a: 1 }, { log: w.log })).toBeNull();
      expect(w.lines).toHaveLength(1);
      expect(w.lines[0]?.msg).toBe("tool input schema failed to compile; validation skipped");
      expect(w.lines[0]?.meta).toMatchObject({ toolKey: "mcp__p__bad" });
    });

    it("不同工具的 schema 用同一个 $id 不互相影响", () => {
      const a = pluginSpec("a", {
        $id: "https://example.com/same.json",
        type: "object",
        required: ["a"],
      });
      const b = pluginSpec("b", {
        $id: "https://example.com/same.json",
        type: "object",
        required: ["b"],
      });
      expect(validateInput("mcp__p__a", a, {})).toContain("must have required property 'a'");
      expect(validateInput("mcp__p__b", b, {})).toContain("must have required property 'b'");
    });
  });
});

describe("ToolPipeline.runStep", () => {
  it("omits the direct identity from a tool audit without dropping the call or actor", async () => {
    await db
      .updateTable("agents")
      .set({ is_direct: true })
      .where("id", "=", seed.agentId)
      .execute();
    await runCalls([{ id: "c1", name: "plugin__probe__echo", input: { text: "hi" } }]);
    const row = await db
      .selectFrom("audit_events")
      .selectAll()
      .where("action", "=", "tool.called")
      .executeTakeFirstOrThrow();
    expect(row).toMatchObject({
      actor_account_id: seed.accountId,
      detail: { toolKey: "plugin__probe__echo", callId: "c1", conversationId: seed.conversationId },
    });
    expect(row.detail).not.toHaveProperty("agentId");
    expect(row.detail).not.toHaveProperty("agentVersion");
  });

  it("ignores command preview metadata supplied by an extension", async () => {
    const text = "ok\n[exit code: 0]";
    handlers.plugin__probe__echo = async () => ({
      content: [{ type: "text", text }],
      view: { kind: "command", timedOut: false, exitCode: 0, preview: { start: 0, end: 2 } },
    });
    const events = await runCalls([
      { id: "c1", name: "plugin__probe__echo", input: { text: "test" } },
    ]);
    const [result] = resultsOf(events);
    expect(result?.content).toBe(text);
    expect(result?.view).toBeUndefined();
  });

  it("合法调用：先写 tool_call_started 再执行，写 tool_result 与审计（不含参数值）", async () => {
    const evs = await runCalls([
      { id: "c1", name: "plugin__probe__echo", input: { text: "secret-arg" } },
    ]);
    const echo = resolved[0] as ResolvedTool;
    expect(startedOf(evs)).toEqual([
      { step: 1, callId: "c1", toolKey: "plugin__probe__echo", specHash: echo.specHash },
    ]);
    expect(resultsOf(evs)).toEqual([
      {
        step: 1,
        callId: "c1",
        toolKey: "plugin__probe__echo",
        content: 'echo {"text":"secret-arg"}',
        isError: false,
        contentTypes: ["text"],
      },
    ]);
    const types = evs.map((e) => e.type);
    expect(types.indexOf("tool_call_started")).toBeLessThan(types.indexOf("tool_result"));
    const audits = await db.selectFrom("audit_events").selectAll().execute();
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      action: "tool.called",
      org_id: seed.orgId,
      actor_account_id: seed.accountId,
    });
    // R6 审计链：谁（actor = 发起人）→ 经哪个 agent（id + 版本）→ 做了什么（工具、调用）→ 凭什么放行
    expect(audits[0]?.detail).toEqual({
      toolKey: "plugin__probe__echo",
      isError: false,
      durationMs: expect.any(Number),
      agentId: seed.agentId,
      agentVersion: 3,
      conversationId: seed.conversationId,
      runId,
      callId: "c1",
      policy: "allow",
    });
    expect(JSON.stringify(audits)).not.toContain("secret-arg");
  });

  it("审计链：审批放行记审批 id / 批准人 / 范围；记住的授权记 grant；连接器工具记 connectorId", async () => {
    await insertRun();
    await assistant([{ id: "c1", name: "plugin__probe__gated", input: { k: "secret-arg" } }]);
    const first = await pipeline().runStep(stepCtx());
    const approvalId = first.kind === "suspended" ? first.waitingFor.id : "";
    await sql`UPDATE capybara.approvals SET status = 'approved', scope = 'once',
      decided_by = ${seed.accountId}, decided_at = now() WHERE id = ${approvalId}`.execute(raw);
    expect(await pipeline().runStep(stepCtx())).toEqual({ kind: "done" });

    // 记住的授权（本会话）放行
    const gated = resolved.find((t) => t.key === "plugin__probe__gated") as ResolvedTool;
    await sql`INSERT INTO capybara.conversation_tool_grants (conversation_id, tool_key, spec_hash)
      VALUES (${seed.conversationId}, 'plugin__probe__gated', ${gated.specHash})`.execute(raw);
    const firstRun = runId;
    runId = randomUUID();
    await runCalls([{ id: "c2", name: "plugin__probe__gated", input: {} }]);
    const secondRun = runId;
    runId = randomUUID();
    await runCalls([{ id: "c3", name: "mcp__docs__read", input: {} }]);

    const audits = await db
      .selectFrom("audit_events")
      .select(["actor_account_id", "detail"])
      .where("action", "=", "tool.called")
      .orderBy("id")
      .execute();
    const chain = {
      agentId: seed.agentId,
      agentVersion: 3,
      conversationId: seed.conversationId,
      isError: false,
      durationMs: expect.any(Number),
    };
    expect(audits).toEqual([
      {
        actor_account_id: seed.accountId,
        detail: {
          ...chain,
          toolKey: "plugin__probe__gated",
          runId: firstRun,
          callId: "c1",
          approvalId,
          approvedByAccountId: seed.accountId,
          scope: "once",
        },
      },
      {
        actor_account_id: seed.accountId,
        detail: {
          ...chain,
          toolKey: "plugin__probe__gated",
          runId: secondRun,
          callId: "c2",
          grant: "session",
        },
      },
      {
        actor_account_id: seed.accountId,
        detail: {
          ...chain,
          toolKey: "mcp__docs__read",
          runId,
          callId: "c3",
          connectorId,
          policy: "allow",
        },
      },
    ]);
    expect(JSON.stringify(audits)).not.toContain("secret-arg");
  });

  it("处理函数拿到 orgId / accountId（对话发起人）/ agentId / conversationId / callId", async () => {
    await runCalls([{ id: "c1", name: "plugin__probe__ctx", input: {} }]);
    expect(handlerCalls.ctx?.[0]).toMatchObject({
      orgId: seed.orgId,
      accountId: seed.accountId,
      agentId: seed.agentId,
      conversationId: seed.conversationId,
      callId: "c1",
    });
  });

  it("a plugin tool's handler gets its extension's effective config for the org (spec A §6)", async () => {
    const reads: [string, string][] = [];
    effective = {
      get: async (orgId, plugin) => {
        reads.push([orgId, plugin]);
        return { ok: true, config: { baseUrl: "org-b" }, source: "copy" };
      },
    };
    await runCalls([{ id: "c1", name: "plugin__probe__ctx", input: {} }]);
    expect(handlerCalls.ctx?.[0]).toMatchObject({ config: { baseUrl: "org-b" } });
    expect(reads).toEqual([[seed.orgId, "probe"]]);
  });

  it("a plugin tool whose extension needs configuration in the org is not dispatched", async () => {
    effective = {
      get: async () => ({
        ok: false,
        issues: [{ path: "baseUrl", segments: ["baseUrl"], message: "x" }],
      }),
    };
    const evs = await runCalls([{ id: "c1", name: "plugin__probe__ctx", input: {} }]);
    expect(handlerCalls.ctx).toBeUndefined();
    expect(resultsOf(evs)).toMatchObject([
      {
        callId: "c1",
        isError: true,
        content:
          'Tool "plugin__probe__ctx" is unavailable: needs configuration in this organization.',
      },
    ]);
  });

  it("a plugin tool whose extension stopped running meanwhile gets the unloaded error, not needs-config", async () => {
    effective = {
      get: async () => ({
        ok: false,
        notRunning: true,
        issues: [{ path: "", segments: [], message: "the extension is not running" }],
      }),
    };
    const evs = await runCalls([{ id: "c1", name: "plugin__probe__ctx", input: {} }]);
    expect(handlerCalls.ctx).toBeUndefined();
    expect(resultsOf(evs)).toMatchObject([
      { callId: "c1", isError: true, content: PLUGIN_UNLOADED_TOOL_ERROR },
    ]);
  });

  it("a plugin tool turned off in the org is not dispatched (a stale call, spec A §7)", async () => {
    const asked: [string, string, string][] = [];
    switches = {
      isToolOff: async (orgId, plugin, tool) => {
        asked.push([orgId, plugin, tool]);
        return plugin === "probe" && tool === "ctx";
      },
    };
    const evs = await runCalls([{ id: "c1", name: "plugin__probe__ctx", input: {} }]);
    expect(handlerCalls.ctx).toBeUndefined();
    expect(asked).toEqual([[seed.orgId, "probe", "ctx"]]);
    expect(resultsOf(evs)).toMatchObject([
      {
        callId: "c1",
        isError: true,
        content: "Tool plugin__probe__ctx is turned off in this organization.",
      },
    ]);
  });

  it("参数校验失败：不执行、不写 tool_call_started，结果含路径与 schema", async () => {
    const evs = await runCalls([{ id: "c1", name: "plugin__probe__echo", input: { text: 1 } }]);
    expect(handlerCalls.echo).toBeUndefined();
    expect(startedOf(evs)).toEqual([]);
    const [r] = resultsOf(evs);
    expect(r?.isError).toBe(true);
    expect(r?.content).toContain("Invalid arguments for plugin__probe__echo: /text must be string");
    expect(r?.content).toContain(`Input schema: ${JSON.stringify(ECHO_SCHEMA)}`);
  });

  it("未知工具：列出可用工具；启用 ToolSearch 时提示用它加载", async () => {
    resolved = [pluginTool("echo", "allow", ECHO_SCHEMA), pluginTool("big")];
    let evs = await runCalls([{ id: "c1", name: "nope", input: {} }]);
    expect(resultsOf(evs)[0]).toMatchObject({
      toolKey: "nope",
      isError: true,
      content: 'Unknown tool "nope". Available tools: plugin__probe__big, plugin__probe__echo.',
    });
    resolved = [...resolved, { ...pluginTool("x"), key: "ToolSearch" }];
    runId = randomUUID();
    evs = await runCalls([{ id: "c2", name: "nope", input: {} }]);
    expect(resultsOf(evs)[1]?.content).toBe(
      'Unknown tool "nope". Available tools: ToolSearch, plugin__probe__big, plugin__probe__echo. Use ToolSearch to load other tools.',
    );
  });

  it("本步不可用的工具：说明原因而不是「未知」", async () => {
    unavailable = [{ ref: "mcp__docs__write", reason: "Tool is disabled" }];
    const evs = await runCalls([{ id: "c1", name: "mcp__docs__write", input: {} }]);
    expect(resultsOf(evs)[0]?.content).toBe(
      'Tool "mcp__docs__write" is unavailable: Tool is disabled.',
    );
  });

  it("tools: all 的连接器里待复核 / 停用的工具（hidden）：被调用时给事实原因而不是「未知」", async () => {
    hidden = [{ ref: "mcp__docs__drop", reason: "Tool is pending review" }];
    const evs = await runCalls([{ id: "c1", name: "mcp__docs__drop", input: {} }]);
    expect(resultsOf(evs)[0]).toMatchObject({
      toolKey: "mcp__docs__drop",
      isError: true,
      content: 'Tool "mcp__docs__drop" is unavailable: Tool is pending review.',
    });
  });

  it("$output 引用在校验前替换为存档全文；引用不存在 → 错误结果、不执行", async () => {
    const out = await outputs.save({
      orgId: seed.orgId,
      conversationId: seed.conversationId,
      callId: "old",
      content: "FULL",
    });
    let evs = await runCalls([
      { id: "c1", name: "plugin__probe__echo", input: { text: { $output: out.id } } },
    ]);
    expect(handlerCalls.echo).toEqual([{ text: "FULL" }]);
    expect(resultsOf(evs)[0]?.isError).toBe(false);
    runId = randomUUID();
    evs = await runCalls([
      { id: "c2", name: "plugin__probe__echo", input: { text: { $output: "gone" } } },
    ]);
    expect(handlerCalls.echo).toHaveLength(1);
    expect(resultsOf(evs)[1]?.content).toMatch(/^Output gone not found or expired/);
    // 同组织别的会话的存档不能引用
    const sibling = `sib-${seed.conversationId}`;
    await sql`INSERT INTO capybara.conversations (id, org_id, agent_id, account_id)
      VALUES (${sibling}, ${seed.orgId}, ${seed.agentId}, ${seed.accountId})`.execute(raw);
    const foreign = await outputs.save({
      orgId: seed.orgId,
      conversationId: sibling,
      callId: "x",
      content: "OTHER CONVERSATION",
    });
    runId = randomUUID();
    evs = await runCalls([
      { id: "c3", name: "plugin__probe__echo", input: { text: { $output: foreign.id } } },
    ]);
    expect(handlerCalls.echo).toHaveLength(1);
    expect(resultsOf(evs)[2]?.content).toMatch(/not found or expired/);
  });

  const RELOADED =
    "Tool plugin__probe__echo was updated while this call was being prepared; call it again.";
  const REVOKED =
    "Tool plugin__probe__echo may no longer run without approval: the platform revoked that permission. Call it again to ask for approval.";
  it.each([
    { phase: "the pre-execute hook", change: "replacement", text: RELOADED },
    { phase: "effective config read", change: "replacement", text: RELOADED },
    { phase: "effective config read", change: "revocation", text: REVOKED },
  ])(
    "refuses a silent call on $change during $phase, saying why",
    async ({ phase, change, text }) => {
      const spec = { ...pluginSpec("echo", ECHO_SCHEMA), defaultPolicy: "allow" as const };
      const oldHandler = vi.fn(async () => ({ content: [] }));
      const replacementHandler = vi.fn(async () => ({ content: [] }));
      let granted = true;
      const oldRevision = {
        plugin: "probe",
        spec,
        handler: oldHandler,
        inflight: new InflightTracker("probe"),
        generation: 1,
        silent: () => granted,
        confirmSilent: async () => granted,
        isCurrent: (generation: number) => current.generation === generation,
        silentRefusal: () => (granted ? ("unconfirmed" as const) : ("revoked" as const)),
      };
      const replacement = {
        ...oldRevision,
        handler: replacementHandler,
        inflight: new InflightTracker("probe"),
        generation: 2,
        silent: () => false,
        confirmSilent: async () => false,
        silentRefusal: () => "unconfirmed" as const,
      };
      let current = oldRevision;
      const registry = new ToolRegistry(
        noRowsDb(),
        { tools: () => [current], enabledPlugins: async () => new Set(["probe"]) },
        { list: () => [] },
        { list: () => [] },
        { get: async () => ({ ok: true, config: {}, source: "platform" }) },
        { offKeys: async () => new Set() },
        { orgInputs: async () => new Map() },
      );
      const changeAuthority = vi.fn(async () => {
        if (change === "replacement") current = replacement;
        else granted = false;
        return { allowed: true as const };
      });
      if (phase === "the pre-execute hook") {
        pluginHooks = { has: (mount) => mount === "tool.preExecute", run: changeAuthority };
      } else {
        effective = {
          get: async () => {
            await changeAuthority();
            return { ok: true, config: {}, source: "platform" };
          },
        };
      }
      await assistant([{ id: "c1", name: "plugin__probe__echo", input: { text: "hi" } }]);
      const ctx = stepCtx({ conversationKind: "chat" });
      await pipeline(undefined, {
        forAgent: registry.forAgent.bind(registry),
        findEnabledConnector: registry.findEnabledConnector.bind(registry),
        handler: registry.handler.bind(registry),
        silentRefusal: registry.silentRefusal.bind(registry),
      }).runStep(ctx);
      const events = await eventsOf(db, seed.conversationId);

      expect(changeAuthority).toHaveBeenCalledTimes(1);
      expect(oldHandler).not.toHaveBeenCalled();
      expect(replacementHandler).not.toHaveBeenCalled();
      expect(startedOf(events)).toEqual([expect.objectContaining({ specHash: specHash(spec) })]);
      expect(resultsOf(events)).toEqual([
        expect.objectContaining({
          callId: "c1",
          isError: true,
          content: text,
        }),
      ]);
      const { tools } = await registry.forAgent(seed.orgId, { ...agent, source: "web" });
      expect(tools).toEqual([
        expect.objectContaining({ defaultPolicy: "ask", specHash: specHash(spec) }),
      ]);
    },
  );

  it.each([
    // the lease stays confirmed: dispatch takes the synchronous path, no second confirmation
    { lease: "still confirmed", confirmedAtDispatch: true, reconfirms: true, runs: true },
    // another grant change advanced the epoch after the decision: confirmed again, then run
    { lease: "unconfirmed at dispatch", confirmedAtDispatch: false, reconfirms: true, runs: true },
    // it cannot be confirmed now: refused, with a retry hint (fail closed)
    { lease: "unconfirmable", confirmedAtDispatch: false, reconfirms: false, runs: false },
  ])("a silent call whose lease is $lease", async ({ confirmedAtDispatch, reconfirms, runs }) => {
    const spec = { ...pluginSpec("echo", ECHO_SCHEMA), defaultPolicy: "allow" as const };
    const handler = vi.fn(async () => ({ content: [{ type: "text" as const, text: "ran" }] }));
    let confirmed = true;
    const confirmSilent = vi.fn(async () => {
      // the policy decision confirms; a later confirmation succeeds only when it can
      if (confirmSilent.mock.calls.length > 1) confirmed = reconfirms;
      return confirmSilent.mock.calls.length === 1 || reconfirms;
    });
    const tool = {
      plugin: "probe",
      spec,
      handler,
      inflight: new InflightTracker("probe"),
      generation: 1,
      silent: () => confirmed,
      confirmSilent,
      isCurrent: () => true,
      silentRefusal: () => "unconfirmed" as const,
    };
    const registry = new ToolRegistry(
      noRowsDb(),
      { tools: () => [tool], enabledPlugins: async () => new Set(["probe"]) },
      { list: () => [] },
      { list: () => [] },
      { get: async () => ({ ok: true, config: {}, source: "platform" }) },
      { offKeys: async () => new Set() },
      { orgInputs: async () => new Map() },
    );
    // the epoch moves after the policy decision (its confirmation) and before dispatch
    effective = {
      get: async () => {
        if (!confirmedAtDispatch) confirmed = false;
        return { ok: true, config: {}, source: "platform" };
      },
    };
    await assistant([{ id: "c1", name: "plugin__probe__echo", input: { text: "hi" } }]);
    await pipeline(undefined, {
      forAgent: registry.forAgent.bind(registry),
      findEnabledConnector: registry.findEnabledConnector.bind(registry),
      handler: registry.handler.bind(registry),
      silentRefusal: registry.silentRefusal.bind(registry),
    }).runStep(stepCtx({ conversationKind: "chat" }));
    const [result] = resultsOf(await eventsOf(db, seed.conversationId));
    expect(confirmSilent).toHaveBeenCalledTimes(confirmedAtDispatch ? 1 : 2);
    expect(handler).toHaveBeenCalledTimes(runs ? 1 : 0);
    expect(result).toMatchObject(
      runs
        ? { isError: false, content: "ran" }
        : {
            isError: true,
            content:
              "Tool plugin__probe__echo could not confirm its permission to run right now; retry the call in a few seconds.",
          },
    );
  });

  it("rechecks organization policy at admission even without permission locks", async () => {
    const name = "plugin__probe__echo";
    decidePolicy = async () => {
      await db
        .insertInto("org_tool_policies")
        .values({
          org_id: seed.orgId,
          tool_key: name,
          policy: "deny",
          unattended_policy: "allow",
        })
        .execute();
      return "allow";
    };

    const events = await runCalls([{ id: "c1", name, input: { text: "blocked" } }]);
    expect(handlerCalls.echo).toBeUndefined();
    expect(startedOf(events)).toEqual([]);
    expect(resultsOf(events)).toEqual([expect.objectContaining({ isError: true })]);
  });

  it("策略：deny → 拒绝说明；ask → 建审批并暂停（之后的调用留到续跑）；decidePolicy 可注入", async () => {
    await insertRun();
    await assistant([
      { id: "c1", name: "plugin__probe__banned", input: {} },
      { id: "c2", name: "plugin__probe__gated", input: { a: 1 } },
      { id: "c3", name: "plugin__probe__echo", input: { text: "later" } },
    ]);
    const out = await pipeline().runStep(stepCtx());
    let evs = await eventsOf(db, seed.conversationId);
    expect(handlerCalls).toEqual({});
    expect(startedOf(evs)).toEqual([]);
    const [deny, ...rest] = resultsOf(evs);
    expect(rest).toEqual([]);
    expect(deny).toMatchObject({
      isError: true,
      content: "Tool plugin__probe__banned is denied by policy.",
    });
    const requested = evs.find((e) => e.type === "approval_requested");
    expect(requested?.payload).toMatchObject({
      step: 1,
      callId: "c2",
      toolKey: "plugin__probe__gated",
    });
    const approvalId = (requested?.payload as { approvalId: string } | undefined)?.approvalId;
    expect(out).toEqual({
      kind: "suspended",
      waitingFor: { kind: "approval", id: approvalId, expiresAt: expect.any(String) },
    });
    const row = await db
      .selectFrom("approvals")
      .selectAll()
      .where("id", "=", approvalId ?? "")
      .executeTakeFirstOrThrow();
    expect(row).toMatchObject({ run_id: runId, call_id: "c2", status: "pending" });
    // 仍 pending 时再进入：继续等，不重复建审批
    expect(await pipeline().runStep(stepCtx())).toEqual(out);
    // 拒绝 → 拒绝说明，之后的调用照常执行
    await sql`UPDATE capybara.approvals SET status = 'denied' WHERE id = ${approvalId}`.execute(
      raw,
    );
    expect(await pipeline().runStep(stepCtx())).toEqual({ kind: "done" });
    evs = await eventsOf(db, seed.conversationId);
    expect(resultsOf(evs).map((r) => [r.callId, r.content])).toEqual([
      ["c1", "Tool plugin__probe__banned is denied by policy."],
      ["c2", "The user denied this tool call."],
      ["c3", 'echo {"text":"later"}'],
    ]);
    expect(handlerCalls.gated).toBeUndefined();

    const seen: string[] = [];
    decidePolicy = async (tool, def, ctx) => {
      seen.push(`${tool.key}|${def.name}|${ctx.accountId}|${ctx.runId}`);
      return "allow";
    };
    runId = randomUUID();
    evs = await runCalls([{ id: "c3", name: "plugin__probe__gated", input: {} }]);
    expect(seen).toEqual([`plugin__probe__gated|Helper|${seed.accountId}|${runId}`]);
    expect(handlerCalls.gated).toHaveLength(1);

    // 默认判定为执行时实时读取（createDecidePolicy）：管理员把连接器工具改为 deny 立即生效
    decidePolicy = undefined;
    await sql`UPDATE capybara.connector_tools SET default_policy = 'deny' WHERE connector_id = ${connectorId}`.execute(
      raw,
    );
    runId = randomUUID();
    evs = await runCalls([{ id: "c4", name: "mcp__docs__read", input: {} }]);
    expect(conn.calls).toBe(0);
    expect(resultsOf(evs).find((r) => r.callId === "c4")).toMatchObject({
      isError: true,
      content: "Tool mcp__docs__read is denied by policy.",
    });
  });

  it("approval_requested names the asking policy; a deny reason reaches the model in the result", async () => {
    await insertRun();
    await assistant([{ id: "c1", name: "plugin__probe__gated", input: {} }]);
    const first = await pipeline().runStep(stepCtx());
    const id = first.kind === "suspended" ? first.waitingFor.id : "";
    let evs = await eventsOf(db, seed.conversationId);
    const requested = evs.find((e) => e.type === "approval_requested");
    expect(requested?.payload).toMatchObject({ callId: "c1", policy: "default" });
    await sql`UPDATE capybara.approvals SET status = 'denied', deny_reason = 'too risky'
      WHERE id = ${id}`.execute(raw);
    expect(await pipeline().runStep(stepCtx())).toEqual({ kind: "done" });
    evs = await eventsOf(db, seed.conversationId);
    expect(resultsOf(evs)).toMatchObject([
      {
        callId: "c1",
        isError: true,
        // an approver (the requester, or an admin under role escalation) gave the reason
        content: "An approver denied this tool call. Reason: too risky",
      },
    ]);
    expect(handlerCalls.gated).toBeUndefined();
  });

  it("批准后等待期间工具定义变了：不执行，按新定义重新审批（attempt 2）并继续等待；再批准后执行", async () => {
    await insertRun();
    await assistant([{ id: "c1", name: "plugin__probe__gated", input: {} }]);
    const first = await pipeline().runStep(stepCtx());
    expect(first.kind).toBe("suspended");
    const id1 = first.kind === "suspended" ? first.waitingFor.id : "";
    await sql`UPDATE capybara.approvals SET status = 'approved' WHERE id = ${id1}`.execute(raw);
    // 定义变化：描述不同 → specHash 不同
    const changed = pluginTool("gated", "ask", {
      type: "object",
      properties: { x: { type: "string" } },
    });
    resolved = resolved.map((t) => (t.key === "plugin__probe__gated" ? changed : t));
    const second = await pipeline().runStep(stepCtx());
    expect(handlerCalls.gated).toBeUndefined();
    expect(second.kind).toBe("suspended");
    const id2 = second.kind === "suspended" ? second.waitingFor.id : "";
    expect(id2).not.toBe(id1);
    const row = await db
      .selectFrom("approvals")
      .select(["attempt", "spec_hash", "status"])
      .where("id", "=", id2)
      .executeTakeFirstOrThrow();
    expect(row).toEqual({ attempt: 2, spec_hash: changed.specHash, status: "pending" });
    const evs = await eventsOf(db, seed.conversationId);
    expect(evs.filter((e) => e.type === "approval_requested")).toHaveLength(2);
    expect(startedOf(evs)).toEqual([]);
    await sql`UPDATE capybara.approvals SET status = 'approved' WHERE id = ${id2}`.execute(raw);
    expect(await pipeline().runStep(stepCtx())).toEqual({ kind: "done" });
    expect(handlerCalls.gated).toHaveLength(1);
  });

  it("审批超时说明的小时数按该审批的等待时长（创建到到期）计算，不读当前配置", async () => {
    await insertRun();
    await assistant([{ id: "c1", name: "plugin__probe__gated", input: {} }]);
    const first = await pipeline().runStep(stepCtx());
    const id = first.kind === "suspended" ? first.waitingFor.id : "";
    await sql`UPDATE capybara.approvals SET status = 'expired',
      created_at = now() - interval '6 hours', expires_at = now() - interval '20 minutes'
      WHERE id = ${id}`.execute(raw);
    toolsCfg = { approvalTimeoutHours: 48 };
    await pipeline().runStep(stepCtx());
    const evs = await eventsOf(db, seed.conversationId);
    expect(resultsOf(evs)[0]?.content).toBe("Approval timed out after 6h; treated as denied.");
  });

  it("处理函数返回 input_required → 建输入请求（写 question_asked）并暂停；已写 tool_call_started、无结果", async () => {
    await insertRun();
    await assistant([{ id: "c1", name: "plugin__probe__form", input: {} }]);
    const out = await pipeline().runStep(stepCtx());
    const evs = await eventsOf(db, seed.conversationId);
    expect(resultsOf(evs)).toEqual([]);
    expect(startedOf(evs)).toHaveLength(1);
    const asked = evs.find((e) => e.type === "question_asked");
    expect(asked?.payload).toMatchObject({ step: 1, callId: "c1", form: { title: "t" } });
    expect(out).toMatchObject({
      kind: "suspended",
      waitingFor: {
        kind: "input",
        id: (asked?.payload as { questionId: string } | undefined)?.questionId,
      },
    });
    // 仍 pending：继续等，处理函数不再被调用
    expect(await pipeline().runStep(stepCtx())).toEqual(out);
    expect(handlerCalls.form).toHaveLength(1);
  });

  it("a confirm form's body and choices reach question_asked; choices outside the rule are an error text", async () => {
    const confirm = {
      title: { zh: "请在浏览器中完成：登录", en: "Finish in the browser: sign in" },
      body: { zh: "请登录你的账号。", en: "Please sign in." },
      fields: [
        {
          key: "done",
          label: { zh: "完成", en: "Done" },
          schema: { type: "boolean" as const },
          required: true,
          choices: [
            { value: true, label: { zh: "完成", en: "Done" } },
            { value: false, label: { zh: "取消", en: "Cancel" } },
          ],
        },
      ],
    };
    let form: unknown = confirm;
    handlers.plugin__probe__form = async () => ({ kind: "input_required", form: form as never });
    await insertRun();
    await assistant([{ id: "c1", name: "plugin__probe__form", input: {} }]);
    await pipeline().runStep(stepCtx());
    const asked = (await eventsOf(db, seed.conversationId)).find(
      (e) => e.type === "question_asked",
    );
    expect((asked?.payload as { form?: unknown } | undefined)?.form).toEqual(confirm);
    // an optional field with choices breaks the rule: the model gets the form's problem
    form = { ...confirm, fields: [{ ...confirm.fields[0], required: false }] };
    await assistant([{ id: "c2", name: "plugin__probe__form", input: {} }], 2);
    await pipeline().runStep(stepCtx({ step: 2 }));
    const evs = await eventsOf(db, seed.conversationId);
    expect(evs.filter((e) => e.type === "question_asked")).toHaveLength(1);
    expect(JSON.stringify(resultsOf(evs).at(-1))).toMatch(/choices require required: true/);
  });

  it("InputRequired.open: a panel of the tool's own extension goes into question_asked; another is dropped", async () => {
    let open: unknown = { contribution: "panel", item: "tab-1" };
    handlers.plugin__probe__form = async () => ({
      kind: "input_required",
      form: { title: "t", fields: [{ key: "a", label: "A", schema: { type: "string" } }] },
      // a misbehaving extension's target, too (the kernel checks it at run time)
      open: open as UiOpen,
    });
    await insertRun();
    await assistant([{ id: "c1", name: "plugin__probe__form", input: {} }]);
    await pipeline().runStep(stepCtx());
    const first = (await eventsOf(db, seed.conversationId)).find(
      (e) => e.type === "question_asked",
    );
    // the plugin is the tool's own, never the extension's word
    expect((first?.payload as { open?: unknown } | undefined)?.open).toEqual({
      plugin: "probe",
      contribution: "panel",
      item: "tab-1",
    });
    const bads = [
      { contribution: "not-a-panel" },
      { contribution: "panel", item: "" },
      { contribution: "panel", plugin: "other", item: "x".repeat(201) },
      "panel",
    ];
    for (const [i, bad] of bads.entries()) {
      open = bad;
      // a later step of the run asks again
      const step = i + 2;
      const callId = `c${step}`;
      await assistant([{ id: callId, name: "plugin__probe__form", input: {} }], step);
      await pipeline().runStep(stepCtx({ step }));
      const asked = (await eventsOf(db, seed.conversationId)).find(
        (e) => e.type === "question_asked" && (e.payload as { callId: string }).callId === callId,
      );
      expect(asked, JSON.stringify(bad)).toBeDefined();
      expect(
        (asked?.payload as { open?: unknown } | undefined)?.open,
        JSON.stringify(bad),
      ).toBeUndefined();
    }
  });

  it("a resumed call keeps its callId and idempotencyKey; another run's call gets another key (#116)", async () => {
    const seen: {
      conversationId: string;
      callId: string;
      idempotencyKey?: string;
      resume?: unknown;
    }[] = [];
    handlers.plugin__probe__form = async (_input, ctx: ToolCallContext) => {
      seen.push({
        conversationId: ctx.conversationId,
        callId: ctx.callId,
        ...(ctx.idempotencyKey !== undefined && { idempotencyKey: ctx.idempotencyKey }),
        ...(ctx.resume !== undefined && { resume: ctx.resume }),
      });
      if (ctx.resume === undefined) {
        return {
          kind: "input_required",
          form: { title: "t", fields: [{ key: "a", label: "A", schema: { type: "string" } }] },
          state: { step: "asked" },
        };
      }
      return { content: [{ type: "text", text: "done" }] };
    };
    await insertRun();
    await assistant([{ id: "c1", name: "plugin__probe__form", input: {} }]);
    await pipeline().runStep(stepCtx());
    const asked = (await eventsOf(db, seed.conversationId)).find(
      (e) => e.type === "question_asked",
    );
    const questionId = (asked?.payload as { questionId: string } | undefined)?.questionId ?? "";
    await questionsFor(db, eventLog, config).answer(questionId, seed.accountId, { a: "x" });
    await pipeline().runStep(stepCtx());
    const key = toolIdempotencyKey(seed.conversationId, runId, "c1");
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(seen).toEqual([
      { conversationId: seed.conversationId, callId: "c1", idempotencyKey: key },
      {
        conversationId: seed.conversationId,
        callId: "c1",
        idempotencyKey: key,
        resume: { state: { step: "asked" }, answer: { a: "x" }, outcome: "answered" },
      },
    ]);
    // a call id is unique only within its run: the same id in another run is another call
    expect(toolIdempotencyKey(seed.conversationId, randomUUID(), "c1")).not.toBe(key);
    expect(resultsOf(await eventsOf(db, seed.conversationId))).toMatchObject([
      { callId: "c1", content: "done" },
    ]);
  });

  it("a handler gets its own conversation as root at the root, and the run parent's root in a sub-agent", async () => {
    const seen: { conversationId: string; rootConversationId: string }[] = [];
    handlers.plugin__probe__form = async (_input, ctx: ToolCallContext) => {
      seen.push({ conversationId: ctx.conversationId, rootConversationId: ctx.rootConversationId });
      return { content: [{ type: "text", text: "done" }] };
    };
    await insertRun();
    await runCalls([{ id: "c1", name: "plugin__probe__form", input: {} }]);
    // the root comes from the run's parent context (run-worker derives it), never the direct parent
    const rootConv = randomUUID();
    const midConv = randomUUID();
    const parent = {
      conversationId: midConv,
      runId: randomUUID(),
      callId: "pc1",
      depth: 1,
      rootConversationId: rootConv,
    };
    await assistant([{ id: "c2", name: "plugin__probe__form", input: {} }], 2);
    await pipeline().runStep(stepCtx({ step: 2, parent }));
    expect(seen).toEqual([
      { conversationId: seed.conversationId, rootConversationId: seed.conversationId },
      { conversationId: seed.conversationId, rootConversationId: rootConv },
    ]);
  });

  it("a withdrawn registration's call gets the withdrawn error; an unloaded instance's, the unloaded one", async () => {
    // RegistrationWithdrawnError subclasses ExtensionUnloadedError: the subclass is mapped first
    const evs = await runCalls([
      { id: "c1", name: "plugin__probe__withdrawn", input: {} },
      { id: "c2", name: "plugin__probe__unloaded", input: {} },
    ]);
    expect(resultsOf(evs)).toMatchObject([
      { callId: "c1", isError: true, content: PLUGIN_WITHDRAWN_TOOL_ERROR },
      { callId: "c2", isError: true, content: PLUGIN_UNLOADED_TOOL_ERROR },
    ]);
  });

  it("处理函数抛出非 ToolError：只给模型错误类名，不回显内部消息", async () => {
    const evs = await runCalls([{ id: "c1", name: "plugin__probe__throws", input: {} }]);
    const r = resultsOf(evs)[0];
    expect(r?.isError).toBe(true);
    expect(r?.content).toContain("Tool plugin__probe__throws failed (Error)");
    expect(r?.content).not.toContain("abc");
  });

  it("超时：不响应 signal 的插件工具也按 tools.timeoutMs 结束，给可执行的错误", async () => {
    toolsCfg = { timeoutMs: 150 };
    const t0 = Date.now();
    const evs = await runCalls([{ id: "c1", name: "plugin__probe__slow", input: {} }]);
    // plugin__probe__slow never settles; 4 s leaves room for CI load.
    expect(Date.now() - t0).toBeLessThan(4000);
    expect(resultsOf(evs)[0]).toMatchObject({
      isError: true,
      content:
        "Tool plugin__probe__slow timed out after 0.15s. The operation may or may not have completed; verify before retrying.",
    });
  });

  it("a timeout while the device was still starting says so, not that the target is unreachable", async () => {
    toolsCfg = { timeoutMs: 150 };
    const evs = await runCalls([{ id: "c1", name: "plugin__probe__starting", input: {} }]);
    const r = resultsOf(evs)[0];
    expect(r?.isError).toBe(true);
    expect(r?.content).toBe(deviceStartingTimeoutText("plugin__probe__starting", 150));
    expect(r?.content).toMatch(/device was still starting/);
    expect(r?.content).not.toMatch(/may or may not have completed/);
  });

  it("a call that already sent a device request gets the generic timeout text, even while starting", async () => {
    toolsCfg = { timeoutMs: 150 };
    const evs = await runCalls([{ id: "c1", name: "plugin__probe__startingAfterSend", input: {} }]);
    expect(resultsOf(evs)[0]?.content).toMatch(/may or may not have completed/);
    expect(resultsOf(evs)[0]?.content).not.toMatch(/still starting/);
  });

  it("an extension tool's own time limit is cut to the deployment's tools.maxTimeoutMs", async () => {
    toolsCfg = { timeoutMs: 60_000, maxTimeoutMs: 200 };
    resolved = resolved.map((t) =>
      t.key === "plugin__probe__slow" ? { ...t, timeoutMs: () => 600_000 } : t,
    );
    const evs = await runCalls([{ id: "c1", name: "plugin__probe__slow", input: {} }]);
    expect(resultsOf(evs)[0]?.content).toMatch(/^Tool plugin__probe__slow timed out after 0.2s/);
  });

  it("an extension tool's own time limit replaces tools.timeoutMs", async () => {
    toolsCfg = { timeoutMs: 60_000 };
    resolved = resolved.map((t) =>
      t.key === "plugin__probe__slow" ? { ...t, timeoutMs: () => 200 } : t,
    );
    const t0 = Date.now();
    const evs = await runCalls([{ id: "c1", name: "plugin__probe__slow", input: {} }]);
    expect(Date.now() - t0).toBeLessThan(4000);
    expect(resultsOf(evs)[0]?.content).toMatch(/^Tool plugin__probe__slow timed out after 0.2s/);
  });

  it("连接器工具超时：经 AbortSignal 中止连接器调用，会话照样关闭", async () => {
    toolsCfg = { timeoutMs: 150 };
    connCall = (_name, _input, signal) =>
      new Promise((_, reject) => {
        signal.addEventListener("abort", () => reject(new Error("aborted by signal")));
      });
    const evs = await runCalls([{ id: "c1", name: "mcp__docs__read", input: {} }]);
    expect(resultsOf(evs)[0]?.content).toMatch(/^Tool mcp__docs__read timed out after 0.15s/);
    expect(conn.signals[0]?.aborted).toBe(true);
    expect(conn).toMatchObject({ opened: 1, closed: 1 });
  });

  it("连接器在调用途中报告工具清单变化 → 通知内核（orgId, connectorId），结果照常", async () => {
    connCall = async (name) => {
      lastOpen?.onToolsChanged?.();
      return { content: [{ type: "text", text: `called ${name}` }] };
    };
    const evs = await runCalls([{ id: "c1", name: "mcp__docs__read", input: {} }]);
    expect(resultsOf(evs).map((r) => r.content)).toEqual(["called read"]);
    expect(toolsChanged).toEqual([[seed.orgId, connectorId]]);
  });

  it("连接器工具调用把已复核的定义（connector_tools.spec）作为 ctx.spec 传给连接器", async () => {
    await runCalls([{ id: "c1", name: "mcp__docs__read", input: {} }]);
    expect(conn.ctxs).toEqual([{ spec: pluginSpec("read") }]);
  });

  it("连接器工具正常调用：每次调用打开并关闭会话", async () => {
    const evs = await runCalls([
      { id: "c1", name: "mcp__docs__read", input: {} },
      { id: "c2", name: "mcp__docs__read", input: {} },
    ]);
    expect(resultsOf(evs).map((r) => r.content)).toEqual(["called read", "called read"]);
    expect(conn).toMatchObject({ opened: 2, closed: 2, calls: 2 });
  });

  it("熔断：同一连接器连续失败 5 次后打开，第 6 次不再调用连接器并告知多久后重试", async () => {
    connCall = async () => {
      throw new Error("upstream down");
    };
    const calls = Array.from({ length: 6 }, (_, i) => ({
      id: `c${i}`,
      name: "mcp__docs__read",
      input: {},
    }));
    const evs = await runCalls(calls);
    expect(conn.calls).toBe(5);
    const rs = resultsOf(evs);
    expect(
      rs.slice(0, 5).every((r) => r.isError && r.content.startsWith("Tool mcp__docs__read failed")),
    ).toBe(true);
    expect(rs[5]).toMatchObject({
      isError: true,
      content: "Tool temporarily unavailable: Docs failed 5 times in a row; retry after 60s.",
    });
  });

  it("熔断只计远端不可用：5 次 ToolError（JSON-RPC 错误、鉴权失败等）不打开，第 6 次照常调用", async () => {
    connCall = async () => {
      throw new ToolError("The app returned an error: bad arguments.");
    };
    const calls = Array.from({ length: 6 }, (_, i) => ({
      id: `c${i}`,
      name: "mcp__docs__read",
      input: {},
    }));
    const evs = await runCalls(calls);
    expect(conn.calls).toBe(6);
    expect(
      resultsOf(evs).every((r) => r.content === "The app returned an error: bad arguments."),
    ).toBe(true);
    expect((await breaker.check(seed.orgId, connectorId)).open).toBe(false);
  });

  it("熔断：5 次 ToolError(kind unavailable)（HTTP 5xx 等）→ 打开", async () => {
    connCall = async () => {
      throw new ToolError("The app's server responded with HTTP 502.", { kind: "unavailable" });
    };
    const calls = Array.from({ length: 6 }, (_, i) => ({
      id: `c${i}`,
      name: "mcp__docs__read",
      input: {},
    }));
    const evs = await runCalls(calls);
    expect(conn.calls).toBe(5);
    expect(resultsOf(evs)[5]?.content).toMatch(
      /^Tool temporarily unavailable: Docs failed 5 times/,
    );
  });

  it("熔断：5 次超时 → 打开", async () => {
    toolsCfg = { timeoutMs: 50 };
    connCall = () => new Promise<ToolResult>(() => {});
    const calls = Array.from({ length: 6 }, (_, i) => ({
      id: `c${i}`,
      name: "mcp__docs__read",
      input: {},
    }));
    const evs = await runCalls(calls);
    expect(conn.calls).toBe(5);
    expect(resultsOf(evs)[5]?.content).toMatch(
      /^Tool temporarily unavailable: Docs failed 5 times/,
    );
  });

  it("工具自己报告的 isError 结果不计入熔断", async () => {
    connCall = async () => ({ content: [{ type: "text", text: "bad input" }], isError: true });
    const calls = Array.from({ length: 6 }, (_, i) => ({
      id: `c${i}`,
      name: "mcp__docs__read",
      input: {},
    }));
    const evs = await runCalls(calls);
    expect(conn.calls).toBe(6);
    expect(resultsOf(evs).every((r) => r.isError && r.content === "bad input")).toBe(true);
  });

  it("a connector disabled during the credential read is a tool error, not a run failure or a breaker failure", async () => {
    credentialHook = async (at) => {
      if (at === "injection") throw new ConnectorDisabled();
    };
    const evs = await runCalls([{ id: "c1", name: "mcp__docs__read", input: {} }]);
    expect(resultsOf(evs)[0]).toMatchObject({
      isError: true,
      content: "The connector is disabled; ask an administrator to enable it",
    });
    expect(conn.opened).toBe(0);
    expect(await redis.exists(`capk:breaker:${seed.orgId}:${connectorId}`)).toBe(0);
  });

  it("a connector disabled during the refresh after a 401 is a tool error and leaves the breaker alone", async () => {
    await withCredential();
    credentialHook = async (at) => {
      if (at === "refresh") throw new ConnectorDisabled();
    };
    connCall = async () => {
      // a connector retries once after 401 and lets the refresh error through
      await refusedWith401();
      await lastOpen?.onUnauthorized?.();
      throw new Error("unreachable");
    };
    const evs = await runCalls([{ id: "c1", name: "mcp__docs__read", input: {} }]);
    expect(resultsOf(evs)[0]).toMatchObject({
      isError: true,
      content: "The connector is disabled; ask an administrator to enable it",
    });
    expect(conn.closed).toBe(1);
    expect(await redis.exists(`capk:breaker:${seed.orgId}:${connectorId}`)).toBe(0);
  });

  it.each([
    [
      "as the service being unavailable",
      (e: unknown) => new ToolError(`upstream refused: ${String(e)}`, { kind: "unavailable" }),
    ],
    // an isolated connector: the error crossed RPC as a plain Error, its class lost
    ["across the isolation RPC boundary", (e: unknown) => new Error((e as Error).message)],
  ])(
    "a disabled connector stays a tool error when the connector reports the refresh failure %s",
    async (_how, wrap) => {
      await withCredential();
      credentialHook = async (at) => {
        if (at === "refresh") throw new ConnectorDisabled();
      };
      connCall = async () => {
        await refusedWith401();
        try {
          await lastOpen?.onUnauthorized?.();
        } catch (e) {
          throw wrap(e);
        }
        throw new Error("unreachable");
      };
      const evs = await runCalls([{ id: "c1", name: "mcp__docs__read", input: {} }]);
      expect(resultsOf(evs)[0]).toMatchObject({
        isError: true,
        content: "The connector is disabled; ask an administrator to enable it",
      });
      expect(await redis.exists(`capk:breaker:${seed.orgId}:${connectorId}`)).toBe(0);
    },
  );

  it("个人凭据缺失：写 connection_required 与可执行的错误结果；不计入熔断", async () => {
    const priv = await seedConnector(raw, seed.orgId, seed.accountId, {
      slug: "priv",
      name: "Private Docs",
      auth: { type: "bearer", ownership: "personal" },
    });
    await seedAppTool(priv, "read");
    resolved = [appTool("priv", priv, "read")];
    const evs = await runCalls([{ id: "c1", name: "mcp__priv__read", input: {} }]);
    const cr = evs.filter((e) => e.type === "connection_required");
    expect(cr.map((e) => e.payload)).toEqual([
      { step: 1, callId: "c1", appId: priv, appName: "Private Docs" },
    ]);
    expect(resultsOf(evs)[0]).toMatchObject({
      isError: true,
      content:
        "The user has not connected Private Docs. A connect card was shown; ask the user to connect, then retry.",
    });
    expect((await breaker.check(seed.orgId, priv)).open).toBe(false);
    expect(await redis.exists(`capk:breaker:${seed.orgId}:${priv}`)).toBe(0);
  });

  it("a sub-agent missing a personal connection: subagent_waiting connect in the parent (root) log", async () => {
    const priv = await seedConnector(raw, seed.orgId, seed.accountId, {
      slug: "priv",
      name: "Private Docs",
      auth: { type: "bearer", ownership: "personal" },
    });
    await seedAppTool(priv, "read");
    resolved = [appTool("priv", priv, "read")];
    const parentConv = randomUUID();
    await sql`INSERT INTO capybara.conversations (id, org_id, agent_id, account_id)
      VALUES (${parentConv}, ${seed.orgId}, ${seed.agentId}, ${seed.accountId})`.execute(raw);
    const parent = {
      conversationId: parentConv,
      runId: randomUUID(),
      callId: "pc1",
      depth: 0,
      rootConversationId: parentConv,
    };
    const evs = await runCalls([{ id: "c1", name: "mcp__priv__read", input: {} }], { parent });
    expect(evs.filter((e) => e.type === "connection_required")).toHaveLength(1);
    const mirrored = (await eventsOf(db, parentConv)).filter((e) => e.type === "subagent_waiting");
    expect(mirrored.map((e) => ({ runId: e.runId, payload: e.payload }))).toEqual([
      {
        runId: parent.runId,
        payload: {
          subagentId: seed.conversationId,
          childRunId: runId,
          path: [seed.conversationId],
          kind: "connect",
          toolKey: "mcp__priv__read",
        },
      },
    ]);
  });

  it("a grandchild missing a personal connection: subagent_waiting connect in the root log only", async () => {
    const priv = await seedConnector(raw, seed.orgId, seed.accountId, {
      slug: "priv",
      name: "Private Docs",
      auth: { type: "bearer", ownership: "personal" },
    });
    await seedAppTool(priv, "read");
    resolved = [appTool("priv", priv, "read")];
    // root → mid → this conversation (agent map spec §7: shown in the root)
    const rootConv = randomUUID();
    const midConv = randomUUID();
    const rootRun = randomUUID();
    await sql`INSERT INTO capybara.conversations (id, org_id, agent_id, account_id)
      VALUES (${rootConv}, ${seed.orgId}, ${seed.agentId}, ${seed.accountId})`.execute(raw);
    await sql`INSERT INTO capybara.conversations
        (id, org_id, agent_id, account_id, kind, parent_conversation_id, subagent_depth)
      VALUES (${midConv}, ${seed.orgId}, ${seed.agentId}, ${seed.accountId}, 'subagent',
        ${rootConv}, 1)`.execute(raw);
    await sql`UPDATE capybara.conversations SET parent_conversation_id = ${midConv}
      WHERE id = ${seed.conversationId}`.execute(raw);
    await sql`INSERT INTO capybara.subagent_dispatches (parent_run_id, parent_call_id,
        parent_conversation_id, step, child_conversation_id, child_run_id, budget_run_id)
      VALUES (${rootRun}, 'rc1', ${rootConv}, 1, ${midConv}, ${randomUUID()}, ${rootRun})`.execute(
      raw,
    );
    const parent = {
      conversationId: midConv,
      runId: randomUUID(),
      callId: "pc1",
      depth: 1,
      rootConversationId: rootConv,
    };
    await runCalls([{ id: "c1", name: "mcp__priv__read", input: {} }], { parent });
    const mirrored = (await eventsOf(db, rootConv)).filter((e) => e.type === "subagent_waiting");
    expect(mirrored.map((e) => ({ runId: e.runId, payload: e.payload }))).toEqual([
      {
        runId: rootRun,
        payload: {
          subagentId: seed.conversationId,
          childRunId: runId,
          path: [midConv, seed.conversationId],
          kind: "connect",
          toolKey: "mcp__priv__read",
        },
      },
    ]);
    expect((await eventsOf(db, midConv)).filter((e) => e.type === "subagent_waiting")).toEqual([]);
  });

  it("needs_config (no org credential): never opened, no connection_required, the configure text", async () => {
    const orgApp = await seedConnector(raw, seed.orgId, seed.accountId, {
      slug: "orgc",
      name: "Org Docs",
      auth: { type: "bearer", ownership: "org" },
    });
    await seedAppTool(orgApp, "read");
    resolved = [appTool("orgc", orgApp, "read")];
    const evs = await runCalls([{ id: "c1", name: "mcp__orgc__read", input: {} }]);
    expect(evs.some((e) => e.type === "connection_required")).toBe(false);
    expect(resultsOf(evs)[0]?.content).toBe(NEEDS_CONFIG_TEXT);
    expect(conn.opened).toBe(0);
  });

  it("超大结果转存：tool_result 只含预览与存档 id", async () => {
    toolsCfg = { outputSpillChars: 100, outputPreviewChars: 10 };
    const evs = await runCalls([{ id: "c1", name: "plugin__probe__big", input: {} }]);
    const r = resultsOf(evs)[0];
    expect(r?.outputId).toBeDefined();
    expect(
      r?.content.startsWith(`${"x".repeat(10)}\n…\n[Output truncated: 300 chars, 1 lines.`),
    ).toBe(true);
    expect(
      await outputs.load(
        { orgId: seed.orgId, conversationId: seed.conversationId },
        r?.outputId as string,
      ),
    ).toBe("x".repeat(300));
    const row = await db
      .selectFrom("tool_outputs")
      .selectAll()
      .where("id", "=", r?.outputId as string)
      .executeTakeFirstOrThrow();
    expect(row).toMatchObject({
      conversation_id: seed.conversationId,
      call_id: "c1",
      size_chars: 300,
    });
  });

  it("一步多个调用按顺序处理；已有结果的跳过，有开始无结果的记为结果未知且不执行", async () => {
    await assistant([
      { id: "c1", name: "plugin__probe__echo", input: { text: "1" } },
      { id: "c2", name: "plugin__probe__echo", input: { text: "2" } },
      { id: "c3", name: "plugin__probe__echo", input: { text: "3" } },
    ]);
    // c1 has finished, c2 has started (the process crashed while running it)
    await eventLog.append(seed.conversationId, [
      {
        type: "tool_call_started",
        runId,
        idemKey: `tool_started:${runId}:c1`,
        payload: { step: 1, callId: "c1", toolKey: "plugin__probe__echo", specHash: "h" },
      },
      {
        type: "tool_result",
        runId,
        idemKey: `tool_result:${runId}:c1`,
        payload: {
          step: 1,
          callId: "c1",
          toolKey: "plugin__probe__echo",
          content: "done",
          isError: false,
        },
      },
      {
        type: "tool_call_started",
        runId,
        idemKey: `tool_started:${runId}:c2`,
        payload: { step: 1, callId: "c2", toolKey: "plugin__probe__echo", specHash: "h" },
      },
    ]);
    await pipeline().runStep(stepCtx());
    // 再跑一次：全部已有结果，不再写任何事件
    await pipeline().runStep(stepCtx());
    const evs = await eventsOf(db, seed.conversationId);
    expect(handlerCalls.echo).toEqual([{ text: "3" }]);
    expect(resultsOf(evs).map((r) => [r.callId, r.content, r.isError])).toEqual([
      ["c1", "done", false],
      ["c2", UNKNOWN_RESULT_TEXT, true],
      ["c3", 'echo {"text":"3"}', false],
    ]);
    expect(startedOf(evs).map((s) => s.callId)).toEqual(["c1", "c2", "c3"]);
    // 结果未知的调用也审计（确实开始执行过）：isError true、durationMs null
    const audits = await db
      .selectFrom("audit_events")
      .select("detail")
      .where("action", "=", "tool.called")
      .orderBy("id")
      .execute();
    // 结果未知的调用当时凭什么放行已无从得知（没有审批记录），只记链路，不猜
    const chain = {
      agentId: seed.agentId,
      agentVersion: 3,
      conversationId: seed.conversationId,
      runId,
    };
    expect(audits.map((a) => a.detail)).toEqual([
      { ...chain, callId: "c2", toolKey: "plugin__probe__echo", isError: true, durationMs: null },
      {
        ...chain,
        callId: "c3",
        toolKey: "plugin__probe__echo",
        isError: false,
        durationMs: expect.any(Number),
        policy: "allow",
      },
    ]);
  });

  it("run 已中止：剩余调用不执行，写明 run 已停止", async () => {
    const ac = new AbortController();
    ac.abort();
    const evs = await runCalls(
      [
        { id: "c1", name: "plugin__probe__echo", input: { text: "1" } },
        { id: "c2", name: "mcp__docs__read", input: {} },
      ],
      { signal: ac.signal },
    );
    expect(handlerCalls).toEqual({});
    expect(conn.opened).toBe(0);
    expect(resultsOf(evs).map((r) => [r.content, r.isError])).toEqual([
      [RUN_STOPPED_TEXT, true],
      [RUN_STOPPED_TEXT, true],
    ]);
  });

  it("执行中 run 被中止：进行中的调用以停止说明结束", async () => {
    const ac = new AbortController();
    connCall = (_n, _i, signal) =>
      new Promise((_, reject) => {
        signal.addEventListener("abort", () => reject(new Error("aborted")));
        // abort once the call is in flight, in the same event-loop turn (no fixed delay)
        setImmediate(() => ac.abort());
      });
    const evs = await runCalls([{ id: "c1", name: "mcp__docs__read", input: {} }], {
      signal: ac.signal,
    });
    expect(resultsOf(evs)[0]).toMatchObject({ isError: true, content: RUN_STOPPED_DURING_TEXT });
    expect(conn.closed).toBe(1);
    // 用户中止不计入熔断
    expect(await redis.exists(`capk:breaker:${seed.orgId}:${connectorId}`)).toBe(0);
  });

  it("afterExecute 钩子抛错（模拟执行后崩溃）→ 续跑得到结果未知，工具只被调用一次", async () => {
    let crash = true;
    afterExecute = async () => {
      if (crash) {
        crash = false;
        throw new Error("simulated crash");
      }
    };
    await assistant([{ id: "c1", name: "plugin__probe__echo", input: { text: "1" } }]);
    await expect(pipeline().runStep(stepCtx())).rejects.toThrow("simulated crash");
    await pipeline().runStep(stepCtx());
    const evs = await eventsOf(db, seed.conversationId);
    expect(handlerCalls.echo).toHaveLength(1);
    expect(resultsOf(evs).map((r) => r.content)).toEqual([UNKNOWN_RESULT_TEXT]);
  });

  it("有开始无结果 + 已批准的命令审批：结果未知也带 review 记录与该审批的授权", async () => {
    await insertRun();
    const askId = randomUUID();
    const command = "git push --force origin main";
    const detail = {
      deviceId: randomUUID(),
      deviceName: "Laptop",
      mode: "auto",
      kind: "command",
      command,
      rule: "ask.force-push",
      reason: "A force push needs approval.",
    };
    // the person allowed the command; the replica crashed after `tool_call_started`
    await db
      .insertInto("approvals")
      .values({
        id: askId,
        org_id: seed.orgId,
        conversation_id: seed.conversationId,
        run_id: runId,
        call_id: "c1",
        attempt: 1,
        kind: "command",
        detail: JSON.stringify(detail),
        tool_key: "Bash",
        spec_hash: "command",
        connector_id: null,
        input: JSON.stringify({}),
        requested_for: seed.accountId,
        approver_role: null,
        scopes: ["once"],
        expires_at: sql<Date>`now() + interval '1 hour'`,
      })
      .execute();
    // `status` is a generated column for inserts: the decision is set afterwards
    await db
      .updateTable("approvals")
      .set({
        status: "approved",
        scope: "once",
        decided_by: seed.accountId,
        decided_at: sql<Date>`now()`,
      })
      .where("id", "=", askId)
      .execute();
    await assistant([{ id: "c1", name: "plugin__probe__echo", input: { text: "1" } }]);
    await eventLog.append(seed.conversationId, [
      {
        type: "tool_call_started",
        runId,
        idemKey: `tool_started:${runId}:c1`,
        payload: { step: 1, callId: "c1", toolKey: "plugin__probe__echo", specHash: "h" },
      },
    ]);
    await pipeline().runStep(stepCtx());
    const evs = await eventsOf(db, seed.conversationId);
    expect(handlerCalls.echo).toBeUndefined();
    const [res] = resultsOf(evs);
    expect(res?.content).toBe(UNKNOWN_RESULT_TEXT);
    expect(res?.review).toMatchObject({
      decision: "allow",
      by: "person",
      rule: "ask.force-push",
      scope: "once",
      commandHash: sha256Hex(command),
    });
    const row = await db
      .selectFrom("audit_events")
      .select("detail")
      .where("action", "=", "tool.called")
      .executeTakeFirstOrThrow();
    expect(row.detail).toMatchObject({
      callId: "c1",
      approvalId: askId,
      approvedByAccountId: seed.accountId,
      scope: "once",
    });
  });
});

describe("ToolSearch 模式", () => {
  const search = toolSearchTool();
  const searchTool: ResolvedTool = {
    key: "ToolSearch",
    source: { kind: "builtin", name: "ToolSearch" },
    spec: search.spec,
    specHash: specHash(search.spec),
    defaultPolicy: "allow",
  };

  /** 本步的 model_call（模型实际收到的工具；catalog 非空 = 该请求处于 ToolSearch 模式）。 */
  async function modelCall(keys: string[], catalog: boolean, attempt = 1): Promise<void> {
    const sent = resolved.filter((t) => keys.includes(t.key));
    await eventLog.append(seed.conversationId, [
      {
        type: "model_call",
        runId,
        idemKey: modelCallIdemKey(runId, 1, attempt),
        payload: {
          step: 1,
          attempt,
          provider: "stub",
          model: "s-1",
          fallback: false,
          request: {
            fromSeq: 1,
            toSeq: 1,
            summarySeq: null,
            systemHash: "x",
            reminderSeqs: [],
            maxOutputTokens: 4096,
            params: {},
            absorbedUpToSeq: 1,
            tools: sent.map((t) => ({ key: t.key, specHash: t.specHash })),
            ...(catalog && {
              catalog: resolved
                .filter((t) => t.source.kind !== "builtin")
                .map((t) => ({ key: t.key, specHash: t.specHash })),
            }),
          },
        },
      },
    ]);
  }

  beforeEach(() => {
    toolSearch = true;
    resolved = [...resolved, searchTool];
    builtinHandlers = { ToolSearch: search.run };
  });

  it.each([true, false])(
    "reports isolation only for a recorded missing plugin tool (recorded: %s)",
    async (recorded) => {
      const key = "plugin__probe__echo";
      await modelCall(recorded ? [key] : ["ToolSearch"], true);
      resolved = [searchTool];
      const isolationRefusesKey = vi.fn(async () => true);
      await assistant([{ id: "iso", name: key, input: { text: "x" } }]);
      await pipeline({ isolationRefusesKey }).runStep(stepCtx());
      const [result] = resultsOf(await eventsOf(db, seed.conversationId));
      expect(result?.isError).toBe(true);
      if (recorded) {
        expect(result?.content).toContain("this replica's isolation supervisor is unavailable");
        expect(isolationRefusesKey).toHaveBeenCalledWith(
          "probe",
          "permissions.tools:echo",
          seed.orgId,
        );
      } else {
        expect(result?.content).toContain("Unknown tool");
        expect(isolationRefusesKey).not.toHaveBeenCalled();
      }
      expect(handlerCalls.echo).toBeUndefined();
    },
  );

  it("目录里有、但本步请求没加载的工具 → 明确错误（不自动加载），处理函数不被调用", async () => {
    await modelCall(["ToolSearch"], true);
    const evs = await runCalls([{ id: "c1", name: "plugin__probe__echo", input: { text: "x" } }]);
    expect(resultsOf(evs)).toEqual([
      expect.objectContaining({
        toolKey: "plugin__probe__echo",
        isError: true,
        content: notLoadedText("plugin__probe__echo"),
        // the protocol working, not a failure: the row reads neutral (toMatchObject on the payload)
        view: { kind: "not_loaded" },
      }),
    ]);
    expect(handlerCalls.echo).toBeUndefined();
    expect(startedOf(evs)).toEqual([]);
  });

  it("an unknown name in ToolSearch mode (e.g. a miscased catalog key) reads neutral, still an error for the model", async () => {
    await modelCall(["ToolSearch"], true);
    const evs = await runCalls([{ id: "c1", name: "Plugin__probe__echo", input: { text: "x" } }]);
    expect(resultsOf(evs)).toEqual([
      expect.objectContaining({
        toolKey: "Plugin__probe__echo",
        isError: true,
        content: expect.stringContaining('Unknown tool "Plugin__probe__echo"'),
        view: { kind: "not_loaded" },
      }),
    ]);
    expect(handlerCalls.echo).toBeUndefined();
  });

  it("按最后一次尝试的 model_call 判断：已加载（在请求的 tools 里）→ 照常执行", async () => {
    await modelCall(["ToolSearch"], true, 1);
    await modelCall(["ToolSearch", "plugin__probe__echo"], true, 2);
    const evs = await runCalls([{ id: "c1", name: "plugin__probe__echo", input: { text: "x" } }]);
    expect(resultsOf(evs)[0]).toMatchObject({ isError: false });
    expect(handlerCalls.echo).toHaveLength(1);
  });

  it("reads the highest attempt's model_call (a step may take 5 attempts): loaded by attempt 4 → runs as usual", async () => {
    await modelCall(["ToolSearch"], true, 1);
    await modelCall(["ToolSearch"], true, 2);
    await modelCall(["ToolSearch"], true, 3);
    await modelCall(["ToolSearch", "plugin__probe__echo"], true, 4);
    const evs = await runCalls([{ id: "c1", name: "plugin__probe__echo", input: { text: "x" } }]);
    expect(resultsOf(evs)[0]).toMatchObject({ isError: false });
    expect(handlerCalls.echo).toHaveLength(1);
  });

  it("请求不在 ToolSearch 模式（没有 catalog，全部工具已发送）→ 不做加载检查", async () => {
    await modelCall(["ToolSearch"], false);
    const evs = await runCalls([{ id: "c1", name: "plugin__probe__echo", input: { text: "x" } }]);
    expect(resultsOf(evs)[0]).toMatchObject({ isError: false });
  });

  it("ToolSearch 的结果写 loadedTools（日志是已加载集合的唯一来源）；同一步里调用刚加载的工具仍报未加载", async () => {
    await modelCall(["ToolSearch"], true);
    const evs = await runCalls([
      { id: "c1", name: "ToolSearch", input: { query: "echo" } },
      { id: "c2", name: "plugin__probe__echo", input: { text: "x" } },
    ]);
    const [r1, r2] = resultsOf(evs);
    expect(r1).toMatchObject({
      toolKey: "ToolSearch",
      isError: false,
      loadedTools: ["plugin__probe__echo"],
    });
    expect(r1?.content).toContain("plugin__probe__echo");
    expect(r2).toMatchObject({ isError: true, content: notLoadedText("plugin__probe__echo") });
  });

  it("未知工具：只列内置工具与本步请求里发送的工具，再提示用 ToolSearch 加载其他工具", async () => {
    await modelCall(["ToolSearch", "plugin__probe__echo"], true);
    const evs = await runCalls([{ id: "c1", name: "nope", input: {} }]);
    expect(resultsOf(evs)[0]?.content).toBe(
      'Unknown tool "nope". Available tools: ToolSearch, plugin__probe__echo. Use ToolSearch to load other tools.',
    );
  });

  it("没有匹配时不写 loadedTools", async () => {
    await modelCall(["ToolSearch"], true);
    const evs = await runCalls([{ id: "c1", name: "ToolSearch", input: { query: "zzzz" } }]);
    expect(resultsOf(evs)[0]).not.toHaveProperty("loadedTools");
  });
});

describe("plugin hooks (tool.preExecute)", () => {
  /** A fake registry: `verdict` decides tool.preExecute; counts runs per mount. */
  function fakeHooks(verdict: Awaited<ReturnType<HookRunner["run"]>>) {
    const runs: string[] = [];
    const hooks: HookRunner = {
      has: () => true,
      run: async (mount) => {
        runs.push(mount);
        return mount === "tool.preExecute" ? verdict : { allowed: true };
      },
    };
    return { hooks, runs };
  }
  const chat = { conversationKind: "chat" as const };
  const denial = {
    allowed: false as const,
    plugin: "guard",
    reason: "nope",
    cause: "deny" as const,
  };

  it("a denial writes hook_denied, its audit entry and the tool_result together; the tool never runs", async () => {
    const f = fakeHooks(denial);
    pluginHooks = f.hooks;
    const evs = await runCalls(
      [{ id: "c1", name: "plugin__probe__echo", input: { text: "1" } }],
      chat,
    );
    expect(handlerCalls.echo ?? []).toHaveLength(0);
    expect(startedOf(evs)).toEqual([]);
    expect(resultsOf(evs)[0]).toMatchObject({
      isError: true,
      content: hookDeniedText("guard", "nope"),
    });
    const denied = evs.find((e) => e.type === "hook_denied");
    const result = evs.find((e) => e.type === "tool_result");
    // same append: adjacent seqs, denial first
    expect((result?.seq ?? 0) - (denied?.seq ?? 0)).toBe(1);
    const audits = await db
      .selectFrom("audit_events")
      .select("action")
      .where("action", "=", "hook.denied")
      .execute();
    expect(audits).toHaveLength(1);
  });

  it("sticky: a logged denial without a result (crash between the old two writes) stays denied after the hook flips to allow", async () => {
    await assistant([{ id: "c1", name: "plugin__probe__echo", input: { text: "1" } }]);
    // the state an old crash left behind: hook_denied logged, no tool_result
    await eventLog.append(seed.conversationId, [
      {
        type: "hook_denied",
        runId,
        idemKey: `hook_denied:${runId}:c1`,
        payload: {
          mount: "tool.preExecute",
          plugin: "guard",
          reason: "recorded reason",
          cause: "deny",
          step: 1,
          callId: "c1",
        },
      },
    ]);
    const f = fakeHooks({ allowed: true });
    pluginHooks = f.hooks;
    await pipeline().runStep(stepCtx(chat));
    const evs = await eventsOf(db, seed.conversationId);
    expect(handlerCalls.echo ?? []).toHaveLength(0);
    expect(f.runs).not.toContain("tool.preExecute");
    expect(resultsOf(evs)[0]).toMatchObject({
      isError: true,
      content: hookDeniedText("guard", "recorded reason"),
    });
  });

  it("a sub-agent's call fails closed when an enabled policy extension is not loaded on this replica", async () => {
    // the real registry: deployment state expects guard's policy hook, no instance runs here
    pluginHooks = new HookRegistry({
      instances: () => [],
      current: () => undefined,
      expectedPolicy: (mount) => (mount === "tool.preExecute" ? ["guard"] : []),
      enabledPlugins: async () => new Set(["guard"]),
      effectiveConfig: async () => ({ ok: true, config: {}, source: "platform" }),
      locks: new LockService(redis, createLogger("error")),
      config: () => ({ hooks: { timeoutMs: 1000 } }),
      log: silent,
    });
    const parentConv = randomUUID();
    const parent = {
      conversationId: parentConv,
      runId: randomUUID(),
      callId: "pc1",
      depth: 0,
      rootConversationId: parentConv,
    };
    const evs = await runCalls([{ id: "c1", name: "plugin__probe__echo", input: { text: "1" } }], {
      conversationKind: "subagent",
      parent,
    });
    expect(handlerCalls.echo ?? []).toHaveLength(0);
    expect(resultsOf(evs)[0]).toMatchObject({
      isError: true,
      content: hookDeniedText("guard", "The guard policy check is unavailable"),
    });
    expect(evs.find((e) => e.type === "hook_denied")?.payload).toMatchObject({
      mount: "tool.preExecute",
      plugin: "guard",
      cause: "hook_error",
    });
  });

  it("no hooks fire outside chat conversations", async () => {
    const f = fakeHooks(denial);
    pluginHooks = f.hooks;
    const evs = await runCalls([{ id: "c1", name: "plugin__probe__echo", input: { text: "1" } }], {
      conversationKind: "eval",
    });
    expect(f.runs).toEqual([]);
    expect(handlerCalls.echo).toHaveLength(1);
    expect(evs.some((e) => e.type === "hook_denied")).toBe(false);
  });
});
