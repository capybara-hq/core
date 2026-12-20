import { spawn } from "node:child_process";
import { getEventListeners, once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import type { ModelCallOptions, ModelProvider, ModelRequest } from "@capybara-hq/plugin-sdk";
import type { Redis } from "ioredis";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { InflightTracker } from "../../src/extensions/inflight.js";
import type { ExtensionInstance } from "../../src/extensions/instance.js";
import { IsolatedInvocationGrants } from "../../src/extensions/isolated/authorization.js";
import { CodecSinkBudget } from "../../src/extensions/isolated/codecs/index.js";
import { ModelInputs } from "../../src/extensions/isolated/codecs/model-input.js";
import {
  LANE_COLD_START_BUDGET_MS,
  markIsolatedPoint,
} from "../../src/extensions/isolated/cold-start.js";
import {
  readConfiguredExtensionPackage,
  stageConfiguredExtensionPackage,
} from "../../src/extensions/isolated/configured-package.js";
import {
  diagnosticCallContext,
  isolationChildFrameCodingDiagnostics,
  isolationChildPauseDiagnostics,
  isolationStageDiagnostics,
} from "../../src/extensions/isolated/diagnostics.js";
import {
  type BrokerCall,
  IsolatedExtensionQuota,
  IsolatedLanes,
} from "../../src/extensions/isolated/lanes.js";
import {
  bindIsolatedModelProvider,
  type IsolatedModelHost,
} from "../../src/extensions/isolated/model-lane.js";
import { MODEL_RESOLUTION } from "../../src/extensions/isolated/model-resolution.js";
import { startExtensionSandbox } from "../../src/extensions/isolated/sandbox.js";
import type { ExtensionPackageSection } from "../../src/extensions/package.js";
import { ExtensionRegistry } from "../../src/extensions/registry.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { packagePath } from "../../src/packages/tgz.js";
import { prepareModelStream } from "../../src/runtime/providers.js";
import { ExecutionRevoked, RunExecution } from "../../src/runtime/run-execution.js";
import { providerRegistryFor } from "../helpers/runtime.js";
import { packModelFixture } from "./isolated-model-archive.js";
import { type CredentialTrace, credentialCases } from "./isolated-model-credential-lane.js";
import { storageComparison } from "./isolated-model-storage.js";

vi.mock("../../src/extensions/isolated/sandbox.js", { spy: true });
vi.mock("../../src/extensions/isolated/pg-multiplexer.js", () => ({
  PgLeaseLimitError: class extends Error {},
  startPgMultiplexer: async () => ({
    openLane: async () => ({ socket: "/gate/.s.PGSQL.5432", close: async () => {} }),
    close: async () => {},
  }),
}));

// Only container startup and the unused database socket are substituted on macOS.
// Warm the Node loader before lane admission. Registration and setup run in each real child.
async function sandbox(root: string) {
  const child = spawn(
    process.execPath,
    [
      "--import",
      "tsx",
      "--conditions=@capybara-hq/source",
      fileURLToPath(new URL("./isolated-model-session.ts", import.meta.url)),
      root,
    ],
    {
      env: { ...process.env, TSX_TSCONFIG_PATH: "tsconfig.base.json" },
      stdio: ["ignore", "pipe", "pipe", "pipe", "ipc"],
    },
  );
  child.on(
    "message",
    ({ phase, maxRSS, digest }: { phase?: string; maxRSS?: number; digest?: string }) => {
      if (digest) digests.push(digest);
      if (maxRSS) peak = Math.max(peak, maxRSS);
      if (phase) notice?.(phase, () => child.kill("SIGKILL"), exited);
    },
  );
  const exited = once(child, "exit").then(() => {});
  const socket = child.stdio[3];
  if (!(socket instanceof Socket) || !child.stdout || !child.stderr) {
    child.kill();
    throw new Error("No RPC socket");
  }
  let diagnostic = "";
  child.stderr.on("data", (data) => {
    diagnostic += String(data).slice(0, 512);
  });
  await Promise.race([
    once(child.stdout, "data"),
    exited.then(() => {
      throw new Error(diagnostic);
    }),
  ]);
  return {
    input: socket,
    output: socket,
    stderr: child.stderr,
    exited,
    kill: () => child.kill("SIGKILL"),
    close: async () => {
      child.kill();
      await exited;
    },
  };
}
const digests: string[] = [];
let peak = 0;
let notice: ((phase: string, kill: () => void, exit: Promise<void>) => void) | undefined;
let dir: string;
let lanes: IsolatedLanes;
const children: Awaited<ReturnType<typeof sandbox>>[] = [];
const lifecycle = new AbortController();
const quota = new IsolatedExtensionQuota();
const budget = new CodecSinkBudget(420000);
let epoch = "one";
let allowed = true;
let active = 0;
let confirmations = 0;
const probes: number[] = [];
let barrier: ((org: string | undefined, n: number) => Promise<void>) | undefined;
function gate() {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}
const limits = { runtime: { streamIdleMs: 10000 }, attachments: { requestMediaBytes: 1024 } };
let stale = false;
const grants = new IsolatedInvocationGrants(
  { start() {}, fresh: () => epoch, ensureFresh: async () => epoch },
  8,
);
const plugin = "model-fake";
const inflight = new InflightTracker(plugin);
const extensions = new ExtensionRegistry();
let registry: ReturnType<typeof providerRegistryFor>;
/** The isolated provider itself, for calls that must reach the child past the registry's cache. */
let provider: ModelProvider;
/** The isolated provider's logged refusals (`noteRefusal`). */
const refusals: unknown[] = [];
let fixture: IsolatedModelHost;
const ref = (model: string) => ({ provider: plugin, model });
const request = (text: string, pad = 0): ModelRequest => ({
  model: "fake-1",
  system: [],
  messages: [
    { role: "user", content: [{ type: "text", text: "x".repeat(pad) }] },
    { role: "user", content: [{ type: "text", text }] },
  ],
  tools: [],
  params: {},
  maxOutputTokens: 256,
});
const signal = new AbortController().signal;

async function launch(
  bytes: Uint8Array,
  count: number,
  brokerFor: (revision: string, section: ExtensionPackageSection) => BrokerCall,
  trace?: CredentialTrace,
) {
  const queue: typeof children = [];
  const file = join(dir, "fixture.tgz");
  await writeFile(file, bytes);
  const archive = await readConfiguredExtensionPackage(file, dir);
  const { root } = await stageConfiguredExtensionPackage(archive, join(dir, "cache"));
  const { section, sha256: revision } = archive.review;
  for (let i = 0; i < count; i++) {
    const child = await sandbox(root);
    children.push(child);
    queue.push(child);
  }
  vi.mocked(startExtensionSandbox).mockImplementation(async () => {
    const child = queue.shift();
    if (!child) throw new Error("Unexpected lane");
    if (!trace) return child;
    // Capture each direction separately before registration, including split binary frames.
    const incoming: Buffer[] = [],
      outgoing: Buffer[] = [];
    child.output.on("data", (bytes: Buffer) => incoming.push(Buffer.from(bytes)));
    const tap = new PassThrough();
    tap.on("data", (bytes: Buffer) => outgoing.push(Buffer.from(bytes)));
    tap.pipe(child.input);
    child.input.once("close", () => tap.destroy());
    trace.frames.push(() => [Buffer.concat(incoming), Buffer.concat(outgoing)]);
    return { ...child, input: tap };
  });
  // the test seam's admission of model-provider@2 (until the 4.4a marking); the identity is the
  // packed archive's own digest, as a reviewed revision's
  const reviewed = {
    section,
    sha512: archive.sha512,
    grant: { modelProviderFixture: true as const },
  };
  const instance = new IsolatedLanes({
    manifest: section.manifest,
    entry: packagePath(section.entry),
    configSchemas: section.configSchemas,
    sandbox: {
      engineUrl: "http://engine-proxy",
      image: "fixture",
      packageRoot: root,
      packageFiles: new Map(),
    },
    postgres: { kind: "socket", path: "/db/.s.PGSQL.5432", port: 5432 },
    credential: {
      login: "test",
      url: "postgresql://test@localhost:5432/db?host=%2Frun%2Fextension-postgres",
      database: "db",
      schema: "plugin_model_fake",
      source: {
        current: () => ({ revision: 1, password: "test" }),
        recover: async () => undefined,
      },
    },
    databaseTimeouts: { statementMs: 60000, idleInTransactionMs: 30000 },
    socketDir: dir,
    rls: "enforce",
    signal: lifecycle.signal,
    quota,
    revision,
    modelProvider: { sha512: archive.sha512, warmRole: "worker" },
    cleanupFault: () => {},
    onHandlerFailed: ({ message }) => trace?.warn(message),
    broker: brokerFor(revision, section),
  });
  instances.push(instance);
  const declarations = await instance.register();
  return { instance, revision, reviewed, declarations };
}
const instances: IsolatedLanes[] = [];
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "model-lane-"));
  const { instance, revision, reviewed, declarations } = await launch(
    await packModelFixture(),
    6,
    () => async (method, args, scope) => {
      if (
        method === "broker.kv.get" &&
        !scope.credentialConfig &&
        args[0] === `probe-${probes.length + 1}`
      ) {
        probes.push(confirmations);
        return null;
      }
      throw new Error("Unexpected broker request");
    },
  );
  lanes = instance;
  fixture = {
    log: { warn: (_message: string, fields?: unknown) => refusals.push(fields) },
    quota,
    budget,
    revision,
    roles: ["worker"],
    draining: lifecycle.signal,
    config: async () => ({
      ok: true,
      config: stale ? { changed: true } : undefined,
      source: "platform",
    }),
    async authorize(orgId) {
      const grant = await grants.issue(
        { plugin, ...(orgId && { orgId }) },
        async () => allowed,
        undefined,
        lifecycle.signal,
      );
      if (!grant) return;
      active++;
      let checks = 0;
      return {
        ...grant,
        confirm: async () => {
          confirmations++;
          await barrier?.(orgId, ++checks);
          return (await grant.confirm?.()) === true;
        },
        release() {
          grant.release();
          active--;
        },
      };
    },
  };
  const impl: ModelProvider = markIsolatedPoint({
    ...bindIsolatedModelProvider(reviewed, declarations, lanes, fixture),
  });
  provider = impl;
  extensions.activate({
    name: plugin,
    version: reviewed.section.version,
    manifest: { name: plugin, version: reviewed.section.version },
    inflight,
    provided: new Map([["model-provider@2", impl]]),
  } as unknown as ExtensionInstance);
  registry = providerRegistryFor(
    extensions,
    { get: async () => null, set: async () => "OK" } as unknown as Redis,
    undefined,
    { modelLimits: limits },
  );
});
afterAll(async () => {
  console.info("Process maxRSS (KiB)", { host: process.resourceUsage().maxRSS, child: peak });
  lifecycle.abort();
  await Promise.all(instances.map((instance) => instance.close()));
  await Promise.all(children.map((child) => child.close()));
  if (dir) await rm(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

it("uses deployment and org lanes and settles all four methods under the issuing grant", async () => {
  expect((await registry.listWithStatus())[0]?.models).toHaveLength(3);
  const chat = await registry.resolve("a", ref("fake-1"));
  const events = [];
  for await (const event of chat.provider.stream(request("echo:hello"), { signal }))
    events.push(event);
  expect(events.at(-1)).toMatchObject({ type: "message_complete" });
  const emb = await registry.resolve("a", ref("emb-1"), { kind: "embedding" });
  await expect(
    emb.provider.embed?.({ model: "emb-1", input: ["test"] }, { signal }),
  ).resolves.toMatchObject({ usage: { inputTokens: 1 } });
  const image = await registry.resolve("a", ref("img-1"), { kind: "image_generation" });
  const size = image.info.imageGeneration?.defaultSize;
  if (!size) throw new Error("Missing image size");
  await expect(
    image.provider.generateImage?.(
      { model: "img-1", prompt: "cat", n: 1, size, params: {} },
      { signal },
    ),
  ).resolves.toMatchObject({ usage: { outputImages: 1 } });
  expect(confirmations).toBeGreaterThan(10);
  expect(active).toBe(0);
  expect(budget.usedBytes).toBe(0);
  expect(getEventListeners(signal, "abort")).toHaveLength(0);
});

it("traces a model stream under the harness's diagnostic call id, with the child's frame coding (#1519)", async () => {
  const stages: { callId: string; stage: string }[] = [];
  const coding: { callId: string; frames: number; firstDataMs?: number }[] = [];
  const onStage = (event: unknown) => stages.push(event as (typeof stages)[number]);
  const onCoding = (event: unknown) => coding.push(event as (typeof coding)[number]);
  const onPause = () => {};
  isolationStageDiagnostics.subscribe(onStage);
  isolationChildFrameCodingDiagnostics.subscribe(onCoding);
  isolationChildPauseDiagnostics.subscribe(onPause);
  try {
    const chat = await registry.resolve("a", ref("fake-1"));
    // the first traced stream wakes the child's stamping; a lane already serving the next one
    // stamps its request decode too, so it reports its frame coding on its terminal frame
    for (const callId of ["model-trace-1", "model-trace-2"]) {
      await diagnosticCallContext.run(callId, async () => {
        for await (const event of chat.provider.stream(request("echo:hello"), { signal }))
          expect(event).toBeDefined();
      });
    }
  } finally {
    isolationStageDiagnostics.unsubscribe(onStage);
    isolationChildFrameCodingDiagnostics.unsubscribe(onCoding);
    isolationChildPauseDiagnostics.unsubscribe(onPause);
  }
  const traced = new Set(
    stages.filter((s) => s.callId === "model-trace-2").map((stage) => stage.stage),
  );
  expect([...traced]).toEqual(
    expect.arrayContaining([
      "preflight",
      "admission",
      "frame-coding",
      // its own way on the kernel around the RPC call (#2307)
      "invoke-prepare",
      "invoke-release",
    ]),
  );
  const report = coding.find((c) => c.callId === "model-trace-2");
  expect(report?.frames).toBeGreaterThan(1);
  expect(report?.firstDataMs).toBeGreaterThanOrEqual(0);
});

it("reads no diagnostic clock on an untraced stream through the lane (#2307)", async () => {
  const chat = await registry.resolve("a", ref("fake-1"));
  // warm the lane first, so only the call's own path is counted
  for await (const _event of chat.provider.stream(request("echo:warm"), { signal })) {
  }
  // every diagnostic stamp reads `performance.timeOrigin`; untraced, nothing on the way should
  const origin = vi.spyOn(performance, "timeOrigin", "get");
  try {
    expect(isolationStageDiagnostics.hasSubscribers).toBe(false);
    for await (const event of chat.provider.stream(request("echo:hello"), { signal }))
      expect(event).toBeDefined();
    expect(origin).not.toHaveBeenCalled();
  } finally {
    origin.mockRestore();
  }
});

it("reconfirms each broker callback even without a deployment schema", async () => {
  const { provider } = await registry.resolve("a", ref("fake-1"));
  for await (const _event of provider.stream(
    { ...request("echo:probe"), params: { phase: "callbacks" } },
    { signal },
  )) {
    // Both callbacks run before the first delta.
  }
  expect(probes).toHaveLength(2);
  expect(probes[1]).toBeGreaterThan(probes[0] ?? 0);
});

afterEach(() => {
  barrier = undefined;
  notice = undefined;
  stale = false;
  allowed = true;
  limits.runtime.streamIdleMs = 10000;
  expect(active).toBe(0);
  expect(budget.usedBytes).toBe(0);
  expect(getEventListeners(signal, "abort")).toHaveLength(0);
  expect(quota.waitingCallbacks).toBe(0);
  expect(inflight.size).toBe(0);
});

async function ready(orgId: string) {
  const { provider } = await registry.resolve(orgId, ref("fake-1"));
  return async (req: ModelRequest, caller = signal) => {
    const open = await prepareModelStream(
      provider,
      req,
      { ...ref(req.model), orgId, purpose: "eval", hooks: undefined, step: 0, attempt: 0 },
      caller,
    );
    return open(caller)[Symbol.asyncIterator]();
  };
}

// This lane exercises provider grants without a database. The run remains current until
// withClaim closes the scope, when dispatch must stop before touching the provider.
const execution = new RunExecution(
  undefined as never,
  undefined as never,
  {
    current: () => undefined,
    run: async (check: () => Promise<void>) => check(),
  } as never,
);
const claim = {
  orgId: "a",
  rootId: "root",
  runId: "run",
  conversationId: "child",
  executionId: "active",
};

it("binds a reused provider to each host account at preflight, serving and callback", async () => {
  const { provider } = await registry.resolve("a", ref("fake-1"));
  const preflight = vi.spyOn(quota, "admitPreflight");
  const serving = vi.spyOn(lanes, "invoke");
  const callback = vi.spyOn(quota, "servingCallback");
  try {
    const consume = async (callbacks = false) => {
      if (callbacks) probes.length = 0;
      for await (const _event of provider.stream(
        {
          ...request("echo:probe"),
          params: { ...(callbacks && { phase: "callbacks" }), accountId: "spoofed" },
        },
        { signal },
      )) {
        /* drain */
      }
    };
    await Promise.all(
      ["one", "two"].map((account) =>
        execution.withClaim(
          claim,
          () => true,
          () => consume(),
          account,
        ),
      ),
    );
    await consume();
    const principals = ["account:one", "account:two", "service"];
    expect(preflight.mock.calls.map((c) => c[3]).sort()).toEqual(principals);
    expect(serving.mock.calls.map((c) => c[2].admission)).toEqual(
      expect.arrayContaining([
        { accountId: "one", conversationId: "root" },
        { accountId: "two", conversationId: "root" },
        undefined,
      ]),
    );
    for (const account of ["one", "two", undefined])
      await execution.withClaim(
        claim,
        () => true,
        () => consume(true),
        account,
      );
    for (const principal of principals)
      expect(callback.mock.calls.some((c) => c[0] === "a\0" + principal)).toBe(true);
    for (const [, args] of serving.mock.calls)
      expect(JSON.stringify(args)).not.toMatch(/"one"|"two"|"root"/);
  } finally {
    preflight.mockRestore();
    serving.mockRestore();
    callback.mockRestore();
  }
});

it("lets another account stream while the first account waits behind 16 reservations", async () => {
  const { provider } = await registry.resolve("a", ref("fake-1"));
  const fair = quota.admission;
  const held = Array.from({ length: 16 }, () =>
    fair.reserve({
      org: "a",
      principal: "account:one",
      conversation: "prior",
      work: "stream",
      policy: undefined,
    }),
  );
  const entered = gate();
  const add = fair.add.bind(fair);
  const spy = vi.spyOn(fair, "add").mockImplementation((call) => {
    const remove = add(call);
    if (call.principal === "account:one") entered.open();
    return remove;
  });
  const stream = (account: string, signal: AbortSignal) =>
    execution.withClaim(
      claim,
      () => true,
      async () => {
        for await (const _event of provider.stream(request("echo:ok"), { signal })) {
          /* drain */
        }
      },
      account,
    );
  const abort = new AbortController();
  const pending = stream("one", abort.signal);
  try {
    await Promise.race([
      entered.promise,
      pending.then(() => {
        throw new Error("principal limit bypassed");
      }),
    ]);
    await stream("two", signal);
    expect(fair.size).toBe(1);
    abort.abort();
    await expect(pending).rejects.toMatchObject({ kind: "aborted" });
    expect(fair.size).toBe(0);
  } finally {
    abort.abort();
    await pending.catch(() => {});
    spy.mockRestore();
    for (const release of held) release();
  }
  await stream("one", signal);
});

it("keeps the same grant denial with and without a scheduling account", async () => {
  const open = await ready("a");
  grants.revoke({ plugin, orgId: "a" });
  allowed = false;
  const attempt = async () => (await open(request("echo:test"))).next();
  for (const account of [undefined, "one", "two"]) {
    await expect(execution.withClaim(claim, () => true, attempt, account)).rejects.toMatchObject({
      code: "agent.model_unavailable",
      // the refusal names its bounded reason, never request content (#1519)
      reason: "grant",
      message: "Isolated model provider unavailable (grant)",
    });
  }
});

it("refuses detached model work after its execution scope closes", async () => {
  const open = await ready("a");
  const gate1 = gate();
  let late!: Promise<unknown>;
  await execution.withClaim(
    claim,
    () => true,
    async () => {
      late = gate1.promise.then(async () => {
        const iter = await open(request("echo:test"));
        try {
          return await iter.next();
        } finally {
          await iter.return?.();
        }
      });
    },
    "one",
  );
  gate1.open();
  await expect(late).rejects.toBeInstanceOf(ExecutionRevoked);
});

it("keeps each isolated catalog private even when both orgs follow platform config", async () => {
  const cache = new Map<string, string>();
  let configHash = "initial";
  const cached = providerRegistryFor(
    { list: (point) => extensions.list(point).map((entry) => ({ ...entry, configHash })) },
    {
      get: async (key: string) => cache.get(key) ?? null,
      set: async (key: string, value: string) => cache.set(key, value),
    } as unknown as Redis,
    undefined,
    { modelLimits: limits },
  );
  const names = async (org?: string) =>
    (
      await (org === undefined ? cached.listWithStatus() : cached.listWithStatus(org))
    )[0]?.models.map((m) => m.displayName);
  for (const org of ["a", undefined, "b"]) {
    expect(await names(org)).toContain(`fake-1-${org ?? "platform"}`);
  }
  const before = confirmations;
  for (const org of ["b", "a", undefined])
    expect(await names(org)).toContain(`fake-1-${org ?? "platform"}`);
  expect(confirmations).toBe(before);
  configHash = "next";
  const priorKeys = [...cache.keys()].filter((key) => key.startsWith("cache:capk:models:"));
  expect(priorKeys).toHaveLength(3);
  barrier = async (org, n) => {
    if (org === "a" && n === 3) grants.revoke({ plugin, orgId: org });
  };
  expect((await cached.listWithStatus("a"))[0]).toMatchObject({ errorKind: "aborted", models: [] });
  expect([...cache.keys()].filter((key) => key.startsWith("cache:capk:models:"))).toEqual(
    priorKeys,
  );
  expect(await names("b")).toContain("fake-1-b");
  expect(await names()).toContain("fake-1-platform");
  expect([...cache.keys()].filter((key) => key.startsWith("cache:capk:models:"))).toHaveLength(5);
});

it("reports a worker invocation handed an API lane as a server routing fault", async () => {
  const open = await ready("a");
  type Send = {
    sendInvoke(lane: { identity: { role?: string } }, ...args: unknown[]): Promise<unknown>;
  };
  const target = lanes as unknown as Send;
  const send = target.sendInvoke.bind(lanes);
  const spy = vi.spyOn(target, "sendInvoke").mockImplementationOnce((lane, ...args) => {
    expect(Object.isFrozen(lane.identity)).toBe(true);
    expect(lane.identity.role).toBe("worker");
    return send({ ...lane, identity: Object.freeze({ ...lane.identity, role: "api" }) }, ...args);
  });
  const events = await open(request("echo:wrong"));
  try {
    await expect(events.next()).rejects.toMatchObject({
      kind: "server",
    });
    expect(spy).toHaveBeenCalledOnce();
  } finally {
    await events.return?.();
    spy.mockRestore();
  }
});

it("holds a pinned call during publication and resumes it on rollback", async () => {
  const open = await ready("a");
  const resume = lanes.freezeDispatch();
  const waiting = gate();
  const wait = lanes.beforeAdmission.bind(lanes);
  const spy = vi.spyOn(lanes, "beforeAdmission").mockImplementationOnce((...args) => {
    waiting.open();
    return wait(...args);
  });
  try {
    const events = await open(request("echo:held"));
    const first = events.next();
    await waiting.promise;
    expect(active).toBe(1);
    resume();
    expect((await first).value).toMatchObject({ text: "held" });
    await events.return?.();
  } finally {
    resume();
    spy.mockRestore();
  }
});

storageComparison({
  registry: () => registry,
  digests,
  limits: limits.attachments,
  withdraw() {
    const invoke = lanes.invoke.bind(lanes);
    const spy = vi.spyOn(lanes, "invoke").mockImplementation((...args) => {
      if (args[0] === "model-provider.embed") {
        spy.mockRestore();
        barrier = async (orgId, n) => {
          if (n !== 4 || !orgId) return;
          barrier = undefined;
          grants.revoke({ plugin, orgId });
        };
      }
      return invoke(...args);
    });
  },
});

it("charges overlapping orgs once, releases only the cancelled reader, then admits another call", async () => {
  const a = await ready("a");
  const b = await ready("b");
  const first = await a(request("echo:a", 189000));
  const second = await b(request("echo:b", 197000));
  const holdA = gate(),
    holdB = gate(),
    atA = gate(),
    atB = gate();
  barrier = async (org, n) => {
    if (n !== 3) return;
    if (org === "a") {
      atA.open();
      await holdA.promise;
    } else {
      atB.open();
      await holdB.promise;
    }
  };
  const read = vi.spyOn(ModelInputs.prototype, "read");
  const one = first.next();
  await atA.promise;
  const chargedA = budget.usedBytes;
  expect(chargedA).toBe(Buffer.byteLength(JSON.stringify(request("echo:a", 189000))));
  const two = second.next();
  await atB.promise;
  const chargedB = budget.usedBytes - chargedA;
  expect(chargedB).toBe(Buffer.byteLength(JSON.stringify(request("echo:b", 197000))));
  const over = await a(request("echo:c", 189000));
  await expect(over.next()).rejects.toMatchObject({ kind: "overloaded" });
  expect(read).toHaveBeenCalledTimes(2);
  expect(inflight.size).toBe(2);
  const [left, right] = read.mock.contexts;
  if (!(left instanceof ModelInputs) || !(right instanceof ModelInputs))
    throw new Error("Missing input readers");
  const prior = read.mock.results[0]?.value.metadata;
  expect(left).not.toBe(right);
  expect(() => right?.read({ ticket: prior, offset: 65536 })).toThrow();
  const rejected = expect(one).rejects.toMatchObject({ kind: "aborted" });
  await first.return?.();
  await rejected;
  expect(active).toBe(1);
  expect(budget.usedBytes).toBe(chargedB);
  expect(() => left?.read({ ticket: prior, offset: 65536 })).toThrow();
  barrier = undefined;
  holdA.open();
  const third = await a(request("echo:c", 189000));
  expect((await third.next()).value).toMatchObject({ text: "c" });
  await third.return?.();
  holdB.open();
  expect((await two).value).toMatchObject({ text: "b" });
  await second.return?.();
  read.mockRestore();
});

it("cannot revive a parked read with a new grant for the same org", async () => {
  const open = await ready("a");
  const stalled = await open(request("echo:test", 190000));
  const at = gate(),
    hold = gate();
  barrier = async (_, n) => {
    if (n === 3) {
      at.open();
      await hold.promise;
    }
  };
  const work = stalled.next();
  await at.promise;
  const rejected = expect(work).rejects.toMatchObject({ kind: "aborted" });
  grants.revoke({ plugin, orgId: "a" });
  const fresh = await fixture.authorize("a");
  expect(await fresh?.confirm?.()).toBe(true);
  fresh?.release();
  hold.open();
  await rejected;
});

it.each(["epoch", "config"])(
  "checks %s again before handing a queued delta to the caller",
  async (kind) => {
    const open = await ready("a");
    const iterator = await open(request(`echo:${"x".repeat(700)}`));
    barrier = async (_, n) => {
      if (n === (kind === "epoch" ? 3 : 2)) {
        if (kind === "epoch") {
          epoch += "!";
          allowed = false;
        } else stale = true;
      }
    };
    await expect(iterator.next()).rejects.toMatchObject({ kind: "aborted" });
    epoch += "!";
  },
);

it.each([3, 4])(
  "withdraws a verified embedding during confirmation %i before settlement",
  async (phase) => {
    const { provider } = await registry.resolve("a", ref("emb-1"), { kind: "embedding" });
    const at = gate(),
      hold = gate();
    barrier = async (_, n) => {
      if (n === phase) {
        at.open();
        await hold.promise;
      }
    };
    const pending = provider.embed?.({ model: "emb-1", input: ["test"] }, { signal });
    if (!pending) throw new Error("Expected embed");
    const rejected = expect(pending).rejects.toMatchObject({ kind: "aborted" });
    await at.promise;
    expect(active).toBe(1);
    grants.revoke({ plugin, orgId: "a" });
    hold.open();
    await rejected;
  },
);

it("rejects a verified result if authority ends as the lane reservation is released", async () => {
  const { provider } = await registry.resolve("a", ref("emb-1"), { kind: "embedding" });
  const original = fixture.authorize;
  fixture.authorize = async (orgId) => {
    const grant = await original(orgId);
    if (!grant) throw new Error("Missing org grant");
    return {
      ...grant,
      release() {
        grants.revoke({ plugin, orgId: "a" });
        grant.release();
      },
    };
  };
  try {
    await expect(
      provider.embed?.({ model: "emb-1", input: ["test"] }, { signal }),
    ).rejects.toMatchObject({ kind: "aborted" });
  } finally {
    fixture.authorize = original;
  }
});

it("preserves a vendor authentication error and an outer grant denial", async () => {
  const open = await ready("a");
  await expect((await open(request("fail:auth"))).next()).rejects.toMatchObject({ kind: "auth" });
  grants.revoke({ plugin, orgId: "a" });
  allowed = false;
  await expect((await open(request("echo:test"))).next()).rejects.toMatchObject({
    code: "agent.model_unavailable",
    reason: "grant",
  });
});

it("refuses a model call whose grant check fails as unavailable, never as auth (#2195)", async () => {
  const open = await ready("a");
  const original = fixture.authorize;
  // Drop the cached grant so the next admission reads PostgreSQL, and fail that read.
  grants.revoke({ plugin, orgId: "a" });
  fixture.authorize = (orgId) =>
    grants.issue(
      { plugin, ...(orgId && { orgId }) },
      async () => {
        throw new Error("Connection reset");
      },
      undefined,
      lifecycle.signal,
    );
  try {
    const failure = (await open(request("echo:test"))).next();
    await expect(failure).rejects.toMatchObject({
      code: "agent.model_unavailable",
      details: [{ reason: "recheck_failed" }],
    });
    await expect(failure).rejects.not.toMatchObject({ kind: "auth" });
  } finally {
    fixture.authorize = original;
  }
});

it("cancels an idle stream with no caller activity", async () => {
  limits.runtime.streamIdleMs = 200;
  const iterator = await (await ready("a"))(request("stall"));
  await expect(iterator.next()).rejects.toMatchObject({ kind: "timeout" });
});

it("refuses deployment listing from an org and cross-org resolution before admission", async () => {
  const open = await ready("a");
  const before = confirmations;
  await withOrgScope("b", async () => {
    const result = await registry.listWithStatus();
    expect(result[0]?.models).toEqual([]);
    await expect((await open(request("echo:x"))).next()).rejects.toMatchObject({
      code: "agent.model_unavailable",
    });
  });
  expect(confirmations).toBe(before);
});

it("cancels the real platform listing on the registry deadline", async () => {
  const original = fixture.authorize;
  const held = gate(),
    at = gate(),
    released = gate();
  const clock = vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  fixture.authorize = async (orgId) => {
    expect(orgId).toBeUndefined();
    const grant = await original(orgId);
    if (!grant) throw new Error("Missing platform grant");
    return {
      ...grant,
      confirm: async () => {
        at.open();
        await held.promise;
        return true;
      },
      release() {
        grant.release();
        released.open();
      },
    };
  };
  try {
    let ended = false;
    const listing = registry.listWithStatus().finally(() => {
      ended = true;
    });
    await at.promise;
    // The platform lane is ready and the listing waits on its grant confirmation: its own limit
    // (models.listTimeoutMs, 10 s) ends it; the lane cold start budget covers only a lane start
    // (#1519, as #1824).
    await clock.advanceTimersByTimeAsync(10000 - 1);
    expect(ended).toBe(false);
    await clock.advanceTimersByTimeAsync(1);
    expect((await listing)[0]?.models).toEqual([]);
    await released.promise;
  } finally {
    fixture.authorize = original;
    held.open();
    clock.useRealTimers();
  }
});

it("refuses a listing without its own limit at its entry and logs why (#2205 review)", async () => {
  refusals.length = 0;
  const listing = provider.listModels?.({
    orgId: "a",
    signal,
    [MODEL_RESOLUTION]: { scope: "org", orgId: "a", deadline: performance.now() + 10000 },
  } as unknown as ModelCallOptions);
  await expect(listing).rejects.toMatchObject({
    code: "agent.model_unavailable",
    reason: "call_shape",
  });
  expect(refusals).toContainEqual(
    expect.objectContaining({ method: "listModels", reason: "call_shape" }),
  );
});

it("ends a listing stuck on a warm lane at its own limit, not the cold start budget (#1519)", async () => {
  // As the registry lists (providers.ts): the deadline covers a cold start, the limit does not.
  // Far below LANE_COLD_START_BUDGET_MS, so the two budgets cannot be mistaken for each other.
  const LIMIT = 1500;
  const list = () =>
    provider.listModels?.({
      orgId: "hang",
      signal,
      [MODEL_RESOLUTION]: {
        scope: "org",
        orgId: "hang",
        deadline: performance.now() + LIMIT + LANE_COLD_START_BUDGET_MS,
        limitMs: LIMIT,
      },
    } as ModelCallOptions);
  // The first listing of org "hang" answers: its lane is warm from here on.
  expect((await list())?.length).toBeGreaterThan(0);
  const held = gate();
  notice = (phase) => {
    if (phase === "listing-held") held.open();
  };
  try {
    // Taken before the call: its limit starts later, at the ready lane, so it cannot end sooner.
    const calledAt = performance.now();
    const listing = Promise.resolve(list()).then(
      () => "answered",
      (error: unknown) => error,
    );
    // The child holds the listing on its ready lane: its own limit counts from about here.
    await held.promise;
    const heldAt = performance.now();
    const outcome = await listing;
    const endedAt = performance.now();
    // It ends with the model timeout of its own limit (#2205 review L1)...
    expect(outcome).toMatchObject({ kind: "timeout" });
    // ...not before that limit counted from the call (#2207 review L1), and far before another
    // cold start budget would have run out after the child's hold (the two differ by
    // LANE_COLD_START_BUDGET_MS, so the bound leaves seconds of margin).
    expect(endedAt - calledAt).toBeGreaterThanOrEqual(LIMIT - 50);
    expect(endedAt - heldAt).toBeLessThan(LIMIT + LANE_COLD_START_BUDGET_MS / 2);
  } finally {
    notice = undefined;
  }
});

async function parked(org: string, phase: "terminal" | "ignore") {
  const open = await ready(org);
  const call = request("echo:one");
  call.params = { phase };
  const iterator = await open(call);
  const reached = gate();
  let kill!: () => void;
  let exit!: Promise<void>;
  notice = (name, stop, closed) => {
    if (name !== phase) return;
    kill = stop;
    exit = closed;
    reached.open();
  };
  let work = iterator.next();
  if (phase === "terminal") {
    expect((await work).value).toMatchObject({ type: "text_delta" });
    work = iterator.next();
  }
  await Promise.race([
    reached.promise,
    work.then(() => {
      throw new Error("Premature completion");
    }),
  ]);
  return { work, iterator, kill, exit };
}

it.each(["withdrawal", "drain"])(
  "withholds a terminal while the child owes a reply on %s",
  async (reason) => {
    const drain = new AbortController();
    fixture.draining = drain.signal;
    try {
      const { work } = await parked("a", "terminal");
      const rejected = expect(work).rejects.toMatchObject({ kind: "aborted" });
      if (reason === "withdrawal") grants.revoke({ plugin, orgId: "a" });
      else drain.abort();
      await rejected;
    } finally {
      fixture.draining = lifecycle.signal;
    }
  },
);

it("retires a child that ignores cancellation and leaves the other org available", async () => {
  const { work, iterator, exit } = await parked("b", "ignore");
  const rejected = expect(work).rejects.toMatchObject({ kind: "aborted" });
  await iterator.return?.();
  await rejected;
  await exit;
  const open = await ready("a");
  const healthy = await open(request("echo:live"));
  expect((await healthy.next()).value).toMatchObject({ text: "live" });
  await healthy.return?.();
});

it("does not settle a terminal from a killed child", async () => {
  const { work, kill } = await parked("a", "terminal");
  const rejected = expect(work).rejects.toMatchObject({ kind: "network" });
  kill();
  await rejected;
});

it("ends a pinned call with typed drain on publication without rebinding", async () => {
  lanes.freezeDispatch();
  const waiting = gate();
  const wait = lanes.beforeAdmission.bind(lanes);
  vi.spyOn(lanes, "beforeAdmission").mockImplementationOnce((...args) => {
    waiting.open();
    return wait(...args);
  });
  const listing = registry.listWithStatus();
  await waiting.promise;
  await lanes.beginDrain(performance.now() + 1000);
  expect((await listing)[0]).toMatchObject({ status: "error", errorKind: "aborted", models: [] });
});

// Use a second, independently packed archive. Its registration and two serving
// processes are separate from the config-free comparison above.
credentialCases(async (bytes, brokerFor, trace) => {
  const { instance, revision, reviewed, declarations } = await launch(bytes, 3, brokerFor, trace);
  return {
    host: { ...fixture, revision },
    bind: (host: IsolatedModelHost) =>
      markIsolatedPoint({
        ...bindIsolatedModelProvider(reviewed, declarations, instance, host),
      }),
    killOrg: () => children.at(-1)?.kill(),
  };
}, request);
