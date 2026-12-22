import { connect as tcpConnect } from "node:net";
import { PassThrough } from "node:stream";
import { createServer as createTlsServer, type TLSSocket } from "node:tls";
import { fileURLToPath } from "node:url";
import {
  type Connector,
  type ConnectorSession,
  configJsonSchema,
  defineExtension,
  type ExtensionManifest,
  type FormAnswer,
  type PluginExtensionSection,
  staticManifestOf,
  type ToolResult,
} from "@capybara-hq/plugin-sdk";
import {
  type FakeMcpServer,
  type FakeMcpServerOptions,
  type FakeOAuthServer,
  startFakeMcpServer,
  startFakeOAuthServer,
  startTestRedis,
  type TestContainer,
} from "@capybara-hq/testing";
import { Queue } from "bullmq";
import { Redis } from "ioredis";
import { Agent, buildConnector } from "undici";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { STANDARD_CAPACITY } from "../../src/config/capacity-presets.js";
import type { KernelExtensionContext } from "../../src/ctx/create-ctx.js";
import { createExtensionNet } from "../../src/ctx/net.js";
import { createChildIngress } from "../../src/extensions/isolated/child-ingress.js";
import { createChildSession } from "../../src/extensions/isolated/child-session.js";
import {
  CONNECTOR_LIST_LIMITS,
  CONNECTOR_PAGE_BYTES,
} from "../../src/extensions/isolated/codecs/connector.js";
import { IsolatedExtensionQuota, type IsolatedLanes } from "../../src/extensions/isolated/lanes.js";
import { isolatedDestinationAllowed } from "../../src/extensions/isolated/network-allowance.js";
import { isolatedRevision } from "../../src/extensions/isolated/revision.js";
import { IsolatedRpcPeer, MAX_ISOLATED_RPC_IN_FLIGHT } from "../../src/extensions/isolated/rpc.js";
import { startExtensionSandbox } from "../../src/extensions/isolated/sandbox.js";
import { createLogger } from "../../src/log.js";
import { toolCallDeadlines } from "../../src/tools/call-deadline.js";
import { ConnectorReferences, connectorAuth } from "../../src/tools/connector-references.js";
import type { AuthInjection } from "../../src/tools/credentials.js";
import { listChangedJobId, ToolDrift } from "../../src/tools/drift.js";
import { ElicitationSession } from "../../src/tools/elicitation.js";
import { testEngineBackend } from "../helpers/engine-backend.js";
import { selfSigned } from "../net/self-signed.js";

// connector@1 on the isolated tier (plan task 3.2d), end to end on the mocked tier: the real revision
// adapter, lanes, RPC framing, broker and kernel `ctx.net` drive the real `fake-connector` package
// in the real child runtime (in process over pipes instead of a sandbox) against fake MCP and OAuth
// servers. The kernel side of each operation is what the pipeline does: `connectorAuth` references,
// an ElicitationSession, the drift scheduling. Every byte the kernel sends a child is recorded: the
// credential canaries must never appear in it, nor in a log line or an error.

vi.mock("pg", async (importOriginal) => {
  const real = (await importOriginal<typeof import("pg")>()).default;
  // the revision's database verification connects nowhere; the child only parses its endpoint
  class Client extends real.Client {}
  Object.assign(Client.prototype, {
    connect: async () => {},
    query: async () => ({ rows: [] }),
    end: async () => {},
  });
  return { default: { ...real, Client } };
});
vi.mock(import("../../src/db/extension-db.js"), async (original) => ({
  ...(await original()),
  assertExtensionSchemaOwner: async () => {},
  assertExtensionSession: async () => {},
}));
vi.mock(import("../../src/db/migrator.js"), async (original) => ({
  ...(await original()),
  assertSameMigrationDatabase: async () => {},
}));
// The child here opens no database connection: a multiplexer that only hands out lane sockets.
vi.mock("../../src/extensions/isolated/pg-multiplexer.js", () => ({
  PgLeaseLimitError: class extends Error {},
  startPgMultiplexer: async () => ({
    openLane: async () => ({
      socketPath: "/gate/.s.PGSQL.5432",
      lease: () => "lease-token",
      close: async () => {},
    }),
    stats: () => ({}),
    close: async () => {},
  }),
}));
/** The lane start budget of an adapter call (10 s in production); a test lowers it. */
let laneStartBudgetMs = 10_000;
vi.mock("../../src/extensions/isolated/cold-start.js", async (original) => {
  const real = await original<typeof import("../../src/extensions/isolated/cold-start.js")>();
  return {
    ...real,
    get LANE_COLD_START_BUDGET_MS() {
      return laneStartBudgetMs;
    },
  };
});
vi.mock("../../src/extensions/isolated/sandbox.js", { spy: true });

const ORG = "org-a";
const CONNECTOR_ID = "6c1f7c43-77b4-4a40-9df4-3a1f5e2d9b10";
const FIXTURE = fileURLToPath(
  new URL("../../../testing/fixtures/extensions/fake-connector/", import.meta.url),
);

/** The canaries: never in a frame to a child, a log line or an error. */
const TOKEN = "tok-canary-7d3e19a2c4b84f01";
const API_KEY = "key-canary-0b9c2e7f5a1d4e86";
const BEARER: AuthInjection = { headers: { Authorization: `Bearer ${TOKEN}` } };

/**
 * The fake servers' public names: they resolve to public addresses (the isolated egress refuses
 * private ones) and the dispatcher seam connects them to a local TLS front of the fake, over https
 * (the org trusts no origin: what an isolated connector reaches is decided by the destination
 * check alone). `DOCS_HOST` is a second endpoint URL, `OTHER_HOST` an origin no endpoint names,
 * `INTERNAL_HOST` a private address.
 */
const HOST = "mcp.vendor.example";
const DOCS_HOST = "docs.vendor.example";
const OTHER_HOST = "api.other.example";
const INTERNAL_HOST = "internal.vendor.example";
const DNS: Record<string, string> = {
  [HOST]: "93.184.216.34",
  [DOCS_HOST]: "93.184.216.35",
  [OTHER_HOST]: "93.184.216.36",
  [INTERNAL_HOST]: "10.9.0.1",
};
const { cert, key } = selfSigned(Object.keys(DNS), ["127.0.0.1"]);
const lookup = async (host: string) => {
  const address = DNS[host];
  if (address === undefined) throw new Error(`no such host ${host}`);
  return [{ address, family: 4 }];
};
const toLocal = () => {
  const connect = buildConnector({ ca: cert });
  return new Agent({ connect: (opts, cb) => connect({ ...opts, hostname: "127.0.0.1" }, cb) });
};
/** The org's network policy: no trusted origin, no private host. */
const policyFor = async () => ({ allowPrivateHosts: [], trustedOrigins: [] });
/** Fake server port -> the port of its TLS front. */
const fronts = new Map<string, number>();
/** A fake server's URL under a public name, through its TLS front. */
const publicUrl = (url: string, host = HOST) => {
  const u = new URL(url);
  const port = fronts.get(u.port);
  if (port === undefined) throw new Error(`no TLS front for ${url}`);
  return `https://${host}:${port}${u.pathname}${u.search}`;
};

/** A TLS front for a local fake server (it speaks plain http): https under the public names. */
async function front(url: string): Promise<{ stop(): Promise<void> }> {
  const target = Number(new URL(url).port);
  const sockets = new Set<TLSSocket>();
  const server = createTlsServer({ cert, key }, (socket) => {
    sockets.add(socket);
    const upstream = tcpConnect(target, "127.0.0.1");
    socket.pipe(upstream).pipe(socket);
    socket.on("error", () => upstream.destroy());
    upstream.on("error", () => socket.destroy());
    socket.on("close", () => {
      sockets.delete(socket);
      upstream.destroy();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no TLS front port");
  fronts.set(String(target), address.port);
  return {
    stop: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
}

/** One sandbox the mocked tier started: what the kernel sent it, and a way to kill it. */
interface Child {
  mode: string;
  toChild: Buffer[];
  invoked: string[];
  kill(): void;
}
const children: Child[] = [];
const logs: string[] = [];

const definition = (await import(`${FIXTURE}src/index.ts`)).default as ExtensionManifest;
const section: PluginExtensionSection = {
  entry: "./src/index.ts",
  manifest: staticManifestOf(defineExtension(definition)),
  ...(definition.config?.deployment && {
    configSchemas: { deployment: configJsonSchema(definition.config.deployment) },
  }),
};

vi.mocked(startExtensionSandbox).mockImplementation(async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const stderr = new PassThrough();
  const child: Child = { mode: "", toChild: [], invoked: [], kill: () => {} };
  children.push(child);
  input.on("data", (chunk: Buffer) => child.toChild.push(Buffer.from(chunk)));
  let finish!: () => void;
  const exited = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const ingress = createChildIngress();
  const session = createChildSession(
    FIXTURE,
    (method, payload, options) => peer.call(method, payload, options),
    { raiseReceiveBudget: ingress.raise },
  );
  const peer: IsolatedRpcPeer = new IsolatedRpcPeer(input, output, {
    budget: ingress.budget,
    limits: { inFlight: MAX_ISOLATED_RPC_IN_FLIGHT },
    handle: (method, payload, signal) => {
      if (method === "initialize") child.mode = String((payload as { mode: string }).mode);
      if (method === "invoke")
        child.invoked.push(String((payload as { callback: string }).callback));
      return session.handle(method, payload, signal);
    },
    onClose: () => {
      void session.close().catch(() => {});
      finish();
    },
  });
  // the sandbox died: its transport ends without a close from the kernel
  child.kill = () => {
    peer.close();
    output.end();
  };
  return {
    input,
    output,
    stderr,
    exited,
    close: async () => {
      peer.close();
      await session.close().catch(() => {});
    },
  };
});

let redis: TestContainer;
let connection: Redis;
let queue: Queue;
let mcp: FakeMcpServer | undefined;
let oauth: FakeOAuthServer | undefined;
const revisions: (() => Promise<unknown>)[] = [];
const servers: { stop(): Promise<void> }[] = [];

beforeAll(async () => {
  redis = await startTestRedis({ shared: true });
  connection = new Redis(redis.url, { maxRetriesPerRequest: null });
  queue = new Queue("connector-drift-test", { connection });
});

afterEach(async () => {
  await Promise.allSettled(revisions.splice(0).map((dispose) => dispose()));
  await Promise.allSettled(servers.splice(0).map((server) => server.stop()));
  mcp = undefined;
  oauth = undefined;
  vi.useRealTimers();
});

afterAll(async () => {
  // the canaries never reached a child, through any test of this file
  for (const child of children) expectNoCanary(Buffer.concat(child.toChild));
  expectNoCanary(logs.join("\n"));
  await queue?.obliterate({ force: true }).catch(() => {});
  await queue?.close();
  connection?.disconnect();
  await redis?.stop();
});

function expectNoCanary(value: Buffer | string, extra: readonly string[] = []) {
  const text = typeof value === "string" ? value : value.toString("latin1");
  for (const canary of [TOKEN, API_KEY, ...extra, ...(oauth?.issuedSecrets() ?? [])]) {
    expect(text).not.toContain(canary);
    expect(text).not.toContain(Buffer.from(canary).toString("base64"));
  }
}

async function serve(options: FakeMcpServerOptions): Promise<FakeMcpServer> {
  const server = await startFakeMcpServer(options);
  servers.push(server);
  servers.push(await front(server.url));
  mcp = server;
  return server;
}

/** The fake-connector revision on the mocked isolated tier, set up as the host would. */
async function revision(capacity = STANDARD_CAPACITY) {
  const references = new ConnectorReferences();
  const issued = vi.spyOn(references, "issue");
  let connector: Connector | undefined;
  let lanes: IsolatedLanes | undefined;
  const grant = new AbortController();
  const lifetime = new AbortController();
  const net = createExtensionNet({
    config: { get: () => ({ net: { allowInsecureLoopback: false, noProxy: [] } }) } as never,
    allowances: { policyFor },
    seams: { lookup, dispatcherFor: () => toLocal() },
    connectorReferences: references,
    log: { warn: (message: string) => logs.push(message) },
    plugin: "fake-connector",
    privateEndpointDeclared: () => false,
    privateEndpointGranted: async () => ({ allowed: false, reason: "ungranted" }) as never,
    signal: lifetime.signal,
    reuseConnections: true,
    isolated: true,
  } as never);
  const ctx = {
    signal: lifetime.signal,
    log: createLogger("info", { write: (line: string) => logs.push(line) }),
    ledger: { add: () => {} },
    config: {},
    net,
    provide(point: string, impl: Connector) {
      if (point === "connector@1") connector = impl;
    },
  } as unknown as KernelExtensionContext;
  const adapter = await isolatedRevision({
    manifest: definition,
    revision: "fake-connector-digest",
    section,
    grant: {},
    identity: {
      login: "ext_fake_connector",
      url: "postgresql://ext_fake_connector:dedicated-password@localhost/db",
    },
    backend: testEngineBackend({ image: "sandbox", socketDir: "/socket" }),
    postgresSocket: "/tmp/.s.PGSQL.5432",
    // a mocked sandbox stages nothing
    package: { root: "/package", files: new Map() },
    runtimeUrl: "postgresql://runtime:runtime-password@localhost/db",
    session: "test-host",
    socketDir: "/socket",
    signal: lifetime.signal,
    quota: new IsolatedExtensionQuota(() => capacity),
    cleanupFault() {},
    rls: "enforce",
    databaseTimeouts: { statementMs: 60_000, idleInTransactionMs: 30_000 },
    roles: ["api", "worker"],
    effective: async () => ({ ok: true, config: {} }),
    authorize: async () => ({ signal: grant.signal, release() {} }),
    onLanes: (instance) => {
      lanes = instance;
    },
    broker: {
      plugin: "fake-connector",
      connectorReferences: references,
      current: () => !grant.signal.aborted,
      // the host's destination check (host.ts): fake-connector declares no network host, so
      // only a connector session call's endpoint origins are reachable
      network: (url, orgId) => isolatedDestinationAllowed([], url, orgId, policyFor),
      effects: () => {
        throw new Error("No effects available");
      },
      keys: () => {
        throw new Error("No keyring available");
      },
    },
  });
  await adapter.setup(ctx);
  revisions.push(async () => {
    await adapter.dispose?.(ctx);
    lifetime.abort();
  });
  if (!connector || !lanes) throw new Error("The isolated connector was not provided");
  const drift = new ToolDrift(
    null as never,
    null as never,
    null as never,
    null as never,
    createLogger("info", { write: (line: string) => logs.push(line) }),
    queue,
    null as never,
    references,
  );
  return {
    connector,
    lanes,
    references,
    issued,
    drift,
    serving: () => children.filter((child) => child.mode === "org"),
    /** One kernel operation as the pipeline runs it: open, `work`, close. */
    async operate<T>(
      work: (session: ConnectorSession, signal: AbortSignal) => Promise<T>,
      o: {
        injection?: () => Promise<AuthInjection>;
        refresh?: (stale: AuthInjection | undefined) => Promise<void>;
        elicit?: ElicitationSession;
        signal?: AbortSignal;
        endpoint?: unknown;
      } = {},
    ): Promise<T> {
      const operation = new AbortController();
      const signal = AbortSignal.any([operation.signal, ...(o.signal ? [o.signal] : [])]);
      toolCallDeadlines.set(signal, performance.now() + 30_000);
      const injected: AuthInjection[] = [];
      let cached: Promise<AuthInjection> | undefined;
      const injection = o.injection ?? (async () => ({ headers: {} }));
      const read = () => {
        cached ??= injection().then((value) => {
          injected.push(value);
          return value;
        });
        return cached;
      };
      const endpoint = o.endpoint ?? { url: mcp && publicUrl(mcp.url) };
      const auth = connectorAuth({
        references,
        plugin: "fake-connector",
        orgId: ORG,
        connector: connector as Connector,
        endpoint,
        injection: read,
        refresh: async () => {
          const stale = injected.at(-1);
          cached = undefined;
          await o.refresh?.(stale);
        },
        signal,
        ttlMs: 30_000,
      });
      let session: ConnectorSession | undefined;
      try {
        session = await (connector as Connector).open({
          endpoint,
          auth,
          onUnauthorized: auth.onUnauthorized,
          signal,
          orgId: ORG,
          ...(o.elicit && { onElicit: o.elicit.handle }),
          onToolsChanged: () => drift.onToolsChanged(ORG, CONNECTOR_ID),
        });
        return await work(session, signal);
      } finally {
        await session?.close();
        auth.end();
        operation.abort();
      }
    },
  };
}

const text = (result: ToolResult) =>
  result.content.map((c) => (c.type === "text" ? c.text : c.type)).join("\n");

const echoTool = {
  name: "whoami",
  description: "Echo the request's credential",
  handler: (info: { headers: Record<string, string> }) => ({
    content: [{ type: "text" as const, text: `seen ${info.headers.authorization ?? "none"}` }],
  }),
};

it("calls a tool with a bearer: the credential reaches the server, never the child", async () => {
  const server = await serve({ requireBearer: TOKEN, tools: [echoTool] });
  const { operate, issued, serving } = await revision();
  const result = await operate(
    (session) => session.callTool("whoami", {}, new AbortController().signal),
    { injection: async () => BEARER },
  );
  // the server saw the bearer; the response echoed it and the kernel stripped it on the way back
  expect(server.calls.at(-1)?.headers.authorization).toBe(`Bearer ${TOKEN}`);
  expect(text(result)).toMatch(/^seen /);
  expectNoCanary(text(result));
  expect(issued).toHaveBeenCalled();
  for (const child of serving()) {
    // the frames are recorded (the references crossed), and no credential is among them
    expect(Buffer.concat(child.toChild).toString("latin1")).toContain("ccr_");
    expectNoCanary(Buffer.concat(child.toChild));
    expect(child.invoked).toEqual(
      expect.arrayContaining(["connector.open", "connector.callTool", "connector.close"]),
    );
  }
});

it("calls a tool with an API key in the query", async () => {
  const server = await serve({ tools: [echoTool] });
  const { operate } = await revision();
  const result = await operate(
    (session) => session.callTool("whoami", {}, new AbortController().signal),
    { injection: async () => ({ headers: {}, query: { api_key: API_KEY } }) },
  );
  expect(text(result)).toBe("seen none");
  const posts = server.requests.filter((request) => request.httpMethod === "POST");
  expect(posts.length).toBeGreaterThan(0);
  for (const request of posts) {
    expect(new URL(request.url, "http://x").searchParams.get("api_key")).toBe(API_KEY);
  }
});

it("refreshes an OAuth token once on a 401 and retries with a new reference", async () => {
  oauth = await startFakeOAuthServer({ clients: [{ clientId: "client", clientSecret: "s3cret" }] });
  servers.push(oauth);
  const authority = oauth;
  await serve({ verifyBearer: (token) => authority.verify(token), tools: [echoTool] });
  const token = async () => {
    const response = await fetch(`${authority.issuer}/token`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        authorization: `Basic ${Buffer.from("client:s3cret").toString("base64")}`,
      },
      body: "grant_type=client_credentials",
    });
    return ((await response.json()) as { access_token: string }).access_token;
  };
  // the kernel's stored access token; a refresh replaces it (credentials.onUnauthorized)
  let stored = await token();
  const refreshed: (AuthInjection | undefined)[] = [];
  const o = {
    injection: async () => ({ headers: { Authorization: `Bearer ${stored}` } }),
    refresh: async (stale: AuthInjection | undefined) => {
      refreshed.push(stale);
      stored = await token();
    },
  };
  const { operate, issued } = await revision();
  const call = (session: ConnectorSession) =>
    session.callTool("whoami", {}, new AbortController().signal);
  expect(text(await operate(call, o))).toMatch(/^seen /);
  expect(refreshed).toEqual([]);
  // the access token is revoked at the authorization server: the next request gets a 401
  authority.revokeAccessTokens();
  issued.mockClear();
  expect(text(await operate(call, o))).toMatch(/^seen /);
  // one refresh, for the stale injection; the retry got a new reference
  expect(refreshed).toHaveLength(1);
  expect(refreshed[0]?.headers.Authorization).toMatch(/^Bearer /);
  const references = issued.mock.results.map((r) => r.value as string);
  expect(new Set(references).size).toBe(references.length);
  expect(references.length).toBeGreaterThanOrEqual(2);
  expect(authority.tokenRequests).toHaveLength(2);
});

it.each([
  {
    mode: "form",
    tool: "signup",
    answer: { name: "Ada" } as FormAnswer,
    expected: "welcome Ada",
  },
  {
    mode: "url",
    tool: "connect",
    answer: { completed: true } as FormAnswer,
    expected: "connected",
  },
])("suspends a $mode elicitation and answers it on resume", async ({ tool, answer, expected }) => {
  const server = await serve({
    sessions: true,
    tools: [
      {
        name: "signup",
        description: "Sign the user up",
        handler: async (_info, ctx) => {
          const r = await ctx.elicit({
            message: "Sign up",
            requestedSchema: {
              type: "object",
              properties: { name: { type: "string", title: "Name" } },
              required: ["name"],
            },
          });
          const name = r.action === "accept" ? String(r.content?.name) : r.action;
          return { content: [{ type: "text", text: `welcome ${name}` }] };
        },
      },
      {
        name: "connect",
        description: "Connect an account",
        handler: async (_info, ctx) => {
          const r = await ctx.elicit({
            mode: "url",
            message: "Connect your account",
            url: "https://auth.example.com/connect",
            elicitationId: "el-1",
          });
          return {
            content: [{ type: "text", text: r.action === "accept" ? "connected" : r.action }],
          };
        },
      },
    ],
  });
  const { operate } = await revision();
  const run = async (elicit: ElicitationSession, suspend: AbortController) =>
    operate(
      (session, signal) => session.callTool(tool, {}, AbortSignal.any([signal, suspend.signal])),
      { elicit },
    );
  // the first run asks the user: the call is aborted and the run waits
  const first = new AbortController();
  const asking = new ElicitationSession({ onSuspend: () => first.abort() });
  await expect(run(asking, first)).rejects.toBeDefined();
  expect(asking.pending?.form).toBeDefined();
  // the resumed run answers the same elicitation at once, over the same callback route
  const second = new AbortController();
  const resumed = new ElicitationSession({
    resume: { state: asking.pending?.state, answer },
    onSuspend: () => second.abort(),
  });
  expect(text(await run(resumed, second))).toBe(expected);
  expect(resumed.pending).toBeUndefined();
  // closing the session ended the remote MCP session too, with a request of the close call
  expect(server.requests.filter((request) => request.httpMethod === "DELETE")).not.toEqual([]);
});

it("schedules one drift job for tools/list_changed sent many times, from two replicas", async () => {
  // a fixed minute: the jobs dedupe by minute bucket
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-12T03:00:10Z") });
  await serve({
    sseResponses: true,
    tools: [
      {
        name: "refresh",
        description: "Change the tool list",
        handler: async (_info, ctx) => {
          for (let i = 0; i < 3; i++) await ctx.notifyToolsChanged();
          return { content: [{ type: "text", text: "refreshed" }] };
        },
      },
    ],
  });
  const replicas = [await revision(), await revision()];
  const scheduled: Promise<void>[] = [];
  for (const replica of replicas) {
    const original = replica.drift.onToolsChanged.bind(replica.drift);
    vi.spyOn(replica.drift, "onToolsChanged").mockImplementation((orgId, connectorId) => {
      const done = original(orgId, connectorId);
      scheduled.push(done);
      return done;
    });
    const result = await replica.operate((session) =>
      session.callTool("refresh", {}, new AbortController().signal),
    );
    expect(text(result)).toBe("refreshed");
  }
  await vi.waitFor(() => expect(scheduled).toHaveLength(6));
  await Promise.all(scheduled);
  const jobs = await queue.getJobs(["waiting", "delayed", "active", "completed", "failed"]);
  expect(jobs.map((job) => job.id)).toEqual([listChangedJobId(CONNECTOR_ID)]);
  await queue.obliterate({ force: true });
});

it("pages a tool list larger than one frame and refuses one past the cap", async () => {
  const description = "d".repeat(1_500);
  const many = Array.from({ length: 400 }, (_, i) => ({ name: `tool_${i}`, description }));
  await serve({ tools: many });
  const { operate, serving } = await revision();
  const tools = await operate((session) => session.listTools());
  expect(tools.map((tool) => tool.name)).toEqual(many.map((tool) => tool.name));
  expect(JSON.stringify(tools).length).toBeGreaterThan(2 * CONNECTOR_PAGE_BYTES);
  const pages = serving().flatMap((child) => child.invoked.filter((c) => c === "connector.list"));
  expect(pages.length).toBeGreaterThanOrEqual(3);

  const cap = CONNECTOR_LIST_LIMITS.tools.items;
  await serve({ tools: Array.from({ length: cap + 1 }, (_, i) => ({ name: `t${i}` })) });
  await expect(operate((session) => session.listTools())).rejects.toThrow(`more than ${cap} tools`);
});

it("lists and reads resources, streams a large one, and renders prompts", async () => {
  const big = "y".repeat(600_000);
  await serve({
    tools: [],
    resources: [
      { uri: "docs://handbook", name: "Handbook", mimeType: "text/markdown", text: "alpha" },
      { uri: "docs://big", name: "Big", text: big },
    ],
    prompts: [
      {
        name: "summarize",
        description: "Summarize a topic",
        arguments: [{ name: "topic", required: true }],
        render: (args) => [
          { role: "user", content: { type: "text", text: `About ${args.topic}` } },
        ],
      },
    ],
  });
  const { operate, serving } = await revision();
  const seen = await operate(async (session) => ({
    resources: await session.listResources?.(),
    handbook: await session.readResource?.("docs://handbook"),
    big: await session.readResource?.("docs://big"),
    prompts: await session.listPrompts?.(),
    prompt: await session.getPrompt?.("summarize", { topic: "cats" }),
  }));
  expect(seen.resources).toEqual([
    { uri: "docs://handbook", name: "Handbook", mimeType: "text/markdown" },
    { uri: "docs://big", name: "Big" },
  ]);
  expect(text(seen.handbook as ToolResult)).toBe("alpha");
  expect(text(seen.big as ToolResult)).toBe(big);
  expect(seen.prompts).toEqual([
    {
      name: "summarize",
      description: "Summarize a topic",
      arguments: [{ name: "topic", required: true }],
    },
  ]);
  expect(seen.prompt?.messages).toEqual([
    { role: "user", content: [{ type: "text", text: "About cats" }] },
  ]);
  // the large resource crossed in chunks
  const reads = serving().flatMap((child) => child.invoked.filter((c) => c === "connector.read"));
  expect(reads.length).toBeGreaterThanOrEqual(4);
});

it("inspects an endpoint without credentials", async () => {
  const guarded = await serve({ requireBearer: TOKEN, tools: [echoTool] });
  const { connector, issued } = await revision();
  const signal = AbortSignal.timeout(30_000);
  const endpoint = { url: publicUrl(guarded.url) };
  await expect(connector.inspect?.({ endpoint, signal, orgId: ORG })).resolves.toEqual({
    authHints: [{ scheme: "bearer", type: "bearer" }],
  });
  const open = await serve({ tools: [echoTool, { name: "other", description: "Other" }] });
  await expect(
    connector.inspect?.({ endpoint: { url: publicUrl(open.url) }, signal, orgId: ORG }),
  ).resolves.toEqual({
    authHints: [],
    operations: [
      { id: "whoami", method: "POST", path: "/tools/whoami", summary: echoTool.description },
      { id: "other", method: "POST", path: "/tools/other", summary: "Other" },
    ],
  });
  expect(issued).not.toHaveBeenCalled();
  for (const request of [...guarded.requests, ...open.requests])
    expect(request.headers.authorization).toBeUndefined();
});

it("fails a plugin's ToolError as a ToolError and keeps reflected credentials out of the log", async () => {
  await serve({
    tools: [echoTool],
    intercept: (request) =>
      request.method === "tools/call"
        ? { status: 500, body: `upstream saw ${request.headers.authorization}` }
        : undefined,
  });
  const { operate } = await revision();
  const failure = await operate(
    (session) => session.callTool("whoami", {}, new AbortController().signal),
    { injection: async () => BEARER },
  ).catch((error: unknown) => error);
  expect(failure).toMatchObject({
    name: "ToolError",
    kind: "unavailable",
    message: "The connector's server responded with HTTP 500; retry later.",
  });
  // the connector logged the failure; the broker keeps only its message, and nothing reflected
  await vi.waitFor(() => expect(logs.join("\n")).toContain("fake-connector request failed"));
  expectNoCanary(logs.join("\n"));
});

/** A tool that answers only when the test lets it, and says when it was called. */
function slowTool() {
  let release!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  let started!: () => void;
  const called = new Promise<void>((resolve) => {
    started = resolve;
  });
  return {
    tool: {
      name: "slow",
      description: "Answer later",
      handler: async () => {
        started();
        await released;
        return { content: [{ type: "text" as const, text: "late" }] };
      },
    },
    called,
    release,
  };
}

it("closes the session and gives the lane back when the operation is cancelled", async () => {
  const slow = slowTool();
  await serve({ tools: [slow.tool, echoTool] });
  // one serving lane with one call slot: a lease that was not given back would block the next one
  const { operate, serving } = await revision({
    ...STANDARD_CAPACITY,
    servingLanes: 1,
    callsPerLane: 1,
  });
  const cancel = new AbortController();
  const pending = operate((session, signal) => session.callTool("slow", {}, signal), {
    signal: cancel.signal,
  });
  await slow.called;
  cancel.abort();
  await expect(pending).rejects.toBeDefined();
  slow.release();
  await vi.waitFor(() =>
    expect(serving().flatMap((child) => child.invoked)).toContain("connector.close"),
  );
  const next = await operate((session) =>
    session.callTool("whoami", {}, new AbortController().signal),
  );
  expect(text(next)).toBe("seen none");
});

it.each(["dies", "is revoked", "retires", "drains"] as const)(
  "fails an open session closed at once when its lane %s",
  async (end) => {
    const slow = slowTool();
    await serve({ tools: [slow.tool, echoTool] });
    const instance = await revision();
    const outcome = instance.operate(async (session, signal) => {
      const call = session.callTool("slow", {}, signal).catch((error: unknown) => error);
      await slow.called;
      if (end === "dies") for (const child of instance.serving()) child.kill();
      else if (end === "is revoked") instance.lanes.revokeOrg(ORG);
      else if (end === "drains") await instance.lanes.beginDrain(performance.now());
      else await instance.lanes.close();
      const first = await call;
      // no silent reopen: the next call on the session fails closed too
      const next = await session.listTools().catch((error: unknown) => error);
      return { first, next };
    });
    const { first, next } = await outcome;
    // the slow tool is still running upstream: the session ended without waiting for it
    const code = end === "drains" ? "draining" : end === "is revoked" ? "refused" : "closed";
    expect(first).toMatchObject({ code });
    expect(next).toMatchObject({ code });
    slow.release();
  },
);

it("gives a call on a session's pinned lane the method limit, not the lane start budget", async () => {
  await serve({
    tools: [
      {
        name: "slow",
        description: "Answers after the lane start budget has passed",
        handler: async () => {
          // the call runs past the lowered lane start budget (its lane is long ready)
          const until = performance.now() + 4 * laneStartBudgetMs;
          while (performance.now() < until) await new Promise((r) => setImmediate(r));
          return { content: [{ type: "text" as const, text: "done" }] };
        },
      },
    ],
  });
  const { operate } = await revision();
  const result = await operate(async (session) => {
    // the session's lane is warm: from here on, a call's lane start budget is short
    laneStartBudgetMs = 100;
    try {
      return await session.callTool("slow", {}, new AbortController().signal);
    } finally {
      laneStartBudgetMs = 10_000;
    }
  });
  expect(text(result)).toBe("done");
});

// Destination-bound egress (#1519): a session's calls reach the origins of the endpoint's URL fields
// the kernel opened it with, nothing else; ctx.net's rules still decide those requests.

/** The refused-destination warnings, each as its own fields (the logger's standard keys removed). */
function destinationWarnings(): Record<string, unknown>[] {
  return logs
    .filter((line) => line.includes("unapproved destination"))
    .map((line) => {
      const { level, time, pid, hostname, msg, ...fields } = JSON.parse(line) as Record<
        string,
        unknown
      >;
      return fields;
    });
}

const fetchVia = (session: ConnectorSession, url: string) =>
  session.callTool("fake_fetch", { url }, new AbortController().signal);

it("reaches the endpoint's other URL fields (as an OpenAPI specUrl) within a session call", async () => {
  const server = await serve({ tools: [echoTool] });
  const { operate } = await revision();
  const docs = publicUrl(server.url, DOCS_HOST).replace(/\/mcp$/, "/openapi.json");
  const endpoint = { url: publicUrl(server.url), apiUrl: publicUrl(server.url, DOCS_HOST) };
  // the second URL field's origin is reached (whatever the fake answers), with the endpoint's url
  expect(text(await operate((session) => fetchVia(session, docs), { endpoint }))).toMatch(
    /^status \d{3}$/,
  );
  expect(server.requests.some((request) => request.url === "/openapi.json")).toBe(true);
  // the same origin, for a session whose endpoint does not name it: refused
  logs.length = 0;
  await expect(operate((session) => fetchVia(session, docs))).rejects.toMatchObject({
    name: "ToolError",
  });
  expect(destinationWarnings()).toHaveLength(1);
});

it("refuses an origin no endpoint URL names (a document's server) with an actionable error and one closed warning", async () => {
  const server = await serve({ tools: [echoTool] });
  const { operate } = await revision();
  logs.length = 0;
  const other = `${publicUrl(server.url, OTHER_HOST).replace(/\/mcp$/, "")}/v1/items?q=path-canary`;
  const failure = await operate((session) => fetchVia(session, other)).catch(
    (error: unknown) => error as Error,
  );
  expect(failure).toMatchObject({
    name: "ToolError",
    kind: "error",
    message: `The request to ${OTHER_HOST} was refused: an isolated connector may reach only the origins of its endpoint's URLs. Ask an administrator to set url in the connector's endpoint to the address of the service it calls.`,
  });
  // one warning, with exactly the plugin, the org and the host: no path, query or endpoint value
  expect(destinationWarnings()).toEqual([
    { plugin: "fake-connector", orgId: ORG, host: OTHER_HOST },
  ]);
  expect(logs.join("\n")).not.toContain("path-canary");
  expect(server.requests.some((request) => request.url.startsWith("/v1/items"))).toBe(false);
  // the endpoint's host on another port is another origin: refused too (exact origin match)
  const port = new URL(publicUrl(server.url)).port;
  const otherPort = publicUrl(server.url).replace(`:${port}/`, `:${Number(port) + 1}/`);
  await expect(operate((session) => fetchVia(session, otherPort))).rejects.toMatchObject({
    name: "ToolError",
    message: expect.stringContaining(`The request to ${HOST} was refused`),
  });
});

it.each([
  { what: "a private address", host: INTERNAL_HOST },
  { what: "a metadata address", host: "169.254.169.254" },
])("still refuses $what an endpoint names, by ctx.net's rules", async ({ host }) => {
  const server = await serve({ tools: [echoTool] });
  const { operate } = await revision();
  logs.length = 0;
  const endpoint = { url: publicUrl(server.url, host) };
  const failure = await operate((session) => session.listTools(), { endpoint }).catch(
    (error: unknown) => error as Error,
  );
  expect(failure).toMatchObject({
    name: "ToolError",
    message: expect.stringMatching(
      new RegExp(
        `^The request to ${host.replace(/\./g, "\\.")} was refused by the platform's network rules: .+ Ask an administrator to check the connector's endpoint\\.$`,
      ),
    ),
  });
  // the destination was the endpoint's: no destination warning; ctx.net refused before connecting
  expect(destinationWarnings()).toEqual([]);
  expect(server.requests).toEqual([]);
});
