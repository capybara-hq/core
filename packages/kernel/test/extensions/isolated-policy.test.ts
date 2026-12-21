import { spawn } from "node:child_process";
import { PassThrough } from "node:stream";
import { scheduler } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { type ExtensionManifest, staticManifestOf } from "@capybara-hq/plugin-sdk";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import type { KernelExtensionContext } from "../../src/ctx/create-ctx.js";
import { HookRegistry, type RegisteredHook } from "../../src/extensions/hooks.js";
import { InflightTracker } from "../../src/extensions/inflight.js";
import { createChildIngress } from "../../src/extensions/isolated/child-ingress.js";
import { createChildSession } from "../../src/extensions/isolated/child-session.js";
import { CodecSinkBudget } from "../../src/extensions/isolated/codecs/index.js";
import {
  IsolatedExtensionQuota,
  type IsolatedLanes,
  IsolatedRejection,
} from "../../src/extensions/isolated/lanes.js";
import { isolatedRevision, registeredCallbacks } from "../../src/extensions/isolated/revision.js";
import { IsolatedRpcPeer } from "../../src/extensions/isolated/rpc.js";
import { startExtensionSandbox } from "../../src/extensions/isolated/sandbox.js";
import { createLogger } from "../../src/log.js";
import { testEngineBackend } from "../helpers/engine-backend.js";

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
vi.mock("../../src/extensions/isolated/sandbox.js", { spy: true });
const root = fileURLToPath(
  new URL("../../../testing/fixtures/extensions/isolation-policy/", import.meta.url),
);
const manifest = (await import(`${root}src/index.ts`)).default as ExtensionManifest;
const measureLatency = process.env.CAPYBARA_TEST_POLICY_LATENCY === "1";
let exitDuringDispatch = false;

// Exercise the real lane, child session and RPC peers without starting an OS process in unit tests.
// The opt-in measurement uses the same framing across a process boundary.
function pipeSandbox() {
  const input = new PassThrough();
  const output = new PassThrough();
  const ingress = createChildIngress();
  const session = createChildSession(
    root,
    (method, payload, options) => peer.call(method, payload, options),
    { raiseReceiveBudget: ingress.raise },
  );
  let resolve!: () => void;
  const exited = new Promise<void>((done) => {
    resolve = done;
  });
  const peer: IsolatedRpcPeer = new IsolatedRpcPeer(input, output, {
    budget: ingress.budget,
    handle: async (method, payload, signal) => {
      if (method === "invoke" && exitDuringDispatch) {
        peer.close();
        output.end();
        return;
      }
      return session.handle(method, payload, signal);
    },
    onClose: () => {
      void session.close().finally(resolve);
    },
  });
  return {
    input,
    output,
    stderr: new PassThrough(),
    exited,
    close: async () => {
      peer.close();
      await exited;
    },
  };
}
vi.mocked(startExtensionSandbox).mockImplementation(async () => {
  if (!measureLatency) return pipeSandbox();
  const child = spawn(
    process.execPath,
    [
      "--conditions=@capybara-hq/source",
      "--import",
      "tsx",
      fileURLToPath(new URL("../helpers/policy-child.ts", import.meta.url)),
    ],
    {
      cwd: root,
      env: {
        TSX_TSCONFIG_PATH: fileURLToPath(
          new URL("../../../../tsconfig.base.json", import.meta.url),
        ),
      },
    },
  );
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  return {
    input: child.stdin,
    output: child.stdout,
    stderr: child.stderr,
    exited,
    close: async () => {
      child.kill();
      await exited;
    },
  };
});

const lifetime = new AbortController();
const log = createLogger("error");
const quota = new IsolatedExtensionQuota();
let lanes: IsolatedLanes;
let available = true;
let retiring = false;
const confirm = vi.fn(async () => available);
let authority = new AbortController();
let timeoutMs = 5000;
function registry() {
  const hooks: RegisteredHook[] = [];
  const source = { name: manifest.name, hooks, inflight: new InflightTracker(manifest.name) };
  const ctx = {
    signal: lifetime.signal,
    log,
    config: {},
    ledger: { add() {} },
    hooks: {
      on(
        mount: RegisteredHook["mount"],
        handler: RegisteredHook["handler"],
        options: { mode: RegisteredHook["mode"] },
      ) {
        hooks.push({ mount, handler, mode: options.mode });
      },
    },
  } as unknown as KernelExtensionContext;
  const registry = new HookRegistry({
    instances: () => [source],
    current: () => source,
    enabledPlugins: async () => new Set([source.name]),
    expectedPolicy: () => [source.name],
    effectiveConfig: async () => ({ ok: true, config: {}, source: "platform" }),
    locks: { lease: async () => true },
    config: () => ({ hooks: { timeoutMs } }),
    log,
  });
  const base = {
    orgId: "org-a",
    accountId: "acc",
    agentId: "agent",
    agentVersion: 1,
    conversationId: "conversation",
    runId: "run",
    step: 1,
  };
  const run = (input: unknown = {}) =>
    registry.run(
      "tool.preExecute",
      { ...base, callId: "call", toolKey: "echo", specHash: "hash", input },
      lifetime.signal,
    );
  const model = () =>
    registry.run(
      "model.request",
      {
        ...base,
        purpose: "step",
        attempt: 1,
        provider: "p",
        model: "m",
        request: {
          model: "m",
          system: [],
          messages: [],
          tools: [],
          maxOutputTokens: 10,
          params: {},
        },
      },
      lifetime.signal,
    );
  return { ctx, run, model };
}
const isolated = registry();
const control = registry();
const policyInputBudget = new CodecSinkBudget();
let adapter: Awaited<ReturnType<typeof isolatedRevision>>;
beforeAll(async () => {
  adapter = await isolatedRevision({
    policyInputBudget,
    manifest,
    revision: "policy-test",
    section: { entry: "./src/index.ts", manifest: staticManifestOf(manifest) },
    identity: {
      login: "ext_isolation_policy",
      url: "postgresql://ext_isolation_policy:dedicated-password@localhost/db",
    },
    backend: testEngineBackend({ image: "sandbox", socketDir: "/socket" }),
    postgresSocket: "/tmp/.s.PGSQL.5432",
    // a mocked sandbox stages nothing
    package: { root: "/package", files: new Map() },
    runtimeUrl: "postgresql://runtime:runtime-password@localhost/db",
    session: "test-host",
    socketDir: "/socket",
    signal: lifetime.signal,
    quota,
    cleanupFault() {},
    rls: "enforce",
    databaseTimeouts: { statementMs: 60000, idleInTransactionMs: 30000 },
    roles: ["api"],
    effective: async () => ({ ok: true, config: {} }),
    authorize: async () =>
      available && !retiring ? { signal: authority.signal, confirm, release() {} } : undefined,
    onLanes: (instance) => {
      lanes = instance;
    },
    broker: {
      plugin: manifest.name,
      current: () => true,
      network: async () => false,
      effects: () => {
        throw new Error("No effects");
      },
      keys: () => {
        throw new Error("No keys");
      },
    },
  });
  await adapter.setup(isolated.ctx);
  await manifest.setup(control.ctx);
});
afterAll(async () => {
  await adapter?.dispose?.(isolated.ctx);
  lifetime.abort();
});

it("rejects missing, substituted and undeclared policy registrations", () => {
  const descriptor = {
    kind: "hook.policy",
    mount: "model.request",
    id: "hook.policy:model.request:0",
  };
  const register = (entries: unknown[], mounts: string[]) =>
    registeredCallbacks(entries, [], { refused() {} }, [], mounts);
  expect(() => register([], ["model.request"])).toThrow();
  expect(() =>
    register(
      [{ ...descriptor, kind: "hook.observe", options: { mode: "observe" } }],
      ["model.request"],
    ),
  ).toThrow();
  expect(() => register([descriptor], [])).toThrow();
  expect(() =>
    register([{ ...descriptor, mount: "model.response" }], ["model.response"]),
  ).toThrow();
});

it("runs both mounts and reads the complete payload in the serving lane", async () => {
  const result = await isolated.run({ action: "deny", data: "x".repeat(150000) });
  expect(result).toMatchObject({
    allowed: false,
    cause: "deny",
    reason: expect.stringMatching(/^process-\d+-150000$/),
  });
  if (measureLatency) expect(result).not.toMatchObject({ reason: `process-${process.pid}-150000` });
  expect(await isolated.model()).toEqual({ allowed: true });
  expect(await isolated.run()).toEqual({ allowed: true });
});
it("denies large inputs while the replica budget is exhausted", async () => {
  const input = { data: "x".repeat(20000) };
  expect(policyInputBudget.reserve(policyInputBudget.limitBytes)).toBe(true);
  try {
    expect(await isolated.run(input)).toMatchObject({ allowed: false, cause: "hook_error" });
  } finally {
    policyInputBudget.release(policyInputBudget.limitBytes);
  }
  expect(await isolated.run(input)).toEqual({ allowed: true });
  expect(policyInputBudget.usedBytes).toBe(0);
});
it("denies malformed handler results in process and in isolation", async () => {
  expect(await control.run({ action: "malformed" })).toMatchObject({
    allowed: false,
    cause: "hook_error",
  });
  expect(await isolated.run({ action: "malformed" })).toMatchObject({
    allowed: false,
    cause: "hook_error",
  });
});
it("denies a refused admission", async () => {
  const admit = vi.spyOn(quota, "admitPreflight").mockImplementationOnce(() => {
    throw new IsolatedRejection("preflight_limit");
  });
  try {
    expect(await isolated.run()).toMatchObject({ allowed: false, cause: "hook_error" });
    expect(admit).toHaveBeenCalled();
  } finally {
    admit.mockRestore();
  }
});
it.each([undefined, null, {}, { kind: "allow", deny: "invalid" }, { kind: "deny", reason: 3 }])(
  "denies invalid wire decision %j",
  async (reply) => {
    const invoke = vi.spyOn(lanes, "invoke").mockResolvedValueOnce(reply);
    try {
      expect(await isolated.run()).toMatchObject({ allowed: false, cause: "hook_error" });
    } finally {
      invoke.mockRestore();
    }
  },
);
it.each([true, false])(
  "confirms a dispatched policy while fenced with authority %s",
  async (allowed) => {
    const original = lanes.invoke.bind(lanes);
    confirm.mockClear();
    const spy = vi.spyOn(lanes, "invoke").mockImplementationOnce(async (...args) => {
      const value = await original(...args);
      retiring = true;
      available = allowed;
      return value;
    });
    try {
      expect(await isolated.run()).toMatchObject({ allowed });
      expect(confirm).toHaveBeenCalledOnce();
    } finally {
      retiring = false;
      available = true;
      spy.mockRestore();
    }
  },
);
it("denies when the grant cannot be confirmed after the child returns", async () => {
  const original = lanes.invoke.bind(lanes);
  const invoke = vi.spyOn(lanes, "invoke").mockImplementationOnce(async (...args) => {
    const result = await original(...args);
    available = false;
    return result;
  });
  try {
    expect(await isolated.run()).toMatchObject({ allowed: false, cause: "hook_error" });
    expect(available).toBe(false);
  } finally {
    available = true;
    invoke.mockRestore();
  }
});
it("denies an otherwise valid allow from a revoked generation", async () => {
  const original = lanes.invoke.bind(lanes);
  const invoke = vi.spyOn(lanes, "invoke").mockImplementationOnce(async (...args) => {
    const result = await original(...args);
    authority.abort();
    authority = new AbortController();
    return result;
  });
  try {
    expect(await isolated.run()).toMatchObject({ allowed: false, cause: "hook_error" });
    expect(invoke).toHaveBeenCalledTimes(1);
  } finally {
    invoke.mockRestore();
  }
});
it("drops an allow arriving after the deadline", async () => {
  const invoke = vi.spyOn(lanes, "invoke").mockImplementationOnce(async (_id, _args, scope) => {
    await new Promise<void>((resolve) =>
      scope.signal?.addEventListener("abort", () => resolve(), { once: true }),
    );
    return { kind: "allow" };
  });
  timeoutMs = 50;
  try {
    expect(await isolated.run()).toMatchObject({ allowed: false, cause: "timeout" });
    expect(invoke).toHaveBeenCalled();
  } finally {
    timeoutMs = 5000;
    invoke.mockRestore();
  }
});
it.runIf(measureLatency)("measures warm no-op policy dispatch on the same host", async () => {
  const measure = async ({ run }: ReturnType<typeof registry>) => {
    const samples: number[] = [];
    // Pace both arms at 400 calls/s after warming the serving lane.
    for (let i = 0; i < 100; i++) expect(await run()).toEqual({ allowed: true });
    const epoch = performance.now();
    for (let i = 0; i < 300; i++) {
      const delay = epoch + i * 2.5 - performance.now();
      if (delay > 0) await scheduler.wait(delay);
      const start = performance.now();
      const result = await run();
      const elapsed = performance.now() - start;
      if (!result.allowed) throw new Error(`${i}: ${result.detail ?? result.reason}`);
      samples.push(elapsed);
    }
    samples.sort((a, b) => a - b);
    const percentile = (p: number) => samples[Math.ceil(samples.length * p) - 1] as number;
    return { p50: percentile(0.5), p95: percentile(0.95), p99: percentile(0.99) };
  };
  const baseline = await measure(control);
  const sandbox = await measure(isolated);
  process.stdout.write(
    `${JSON.stringify({ baseline, sandbox, addedP95: sandbox.p95 - baseline.p95 })}\n`,
  );
});
it("denies if the serving child exits mid-decision", async () => {
  exitDuringDispatch = true;
  try {
    expect(await isolated.run(measureLatency ? { action: "exit" } : {})).toMatchObject({
      allowed: false,
      cause: "hook_error",
    });
  } finally {
    exitDuringDispatch = false;
  }
});
