import { channel } from "node:diagnostics_channel";
import { getEventListeners } from "node:events";
import { PassThrough } from "node:stream";
import { SECRET_RAW_READ_KEY_PREFIX, type StaticExtensionManifest } from "@capybara-hq/plugin-sdk";
import { DEVICE_DIAL_IN_PROTOCOL } from "@capybara-hq/plugin-sdk/device-protocol";
import { metrics } from "@opentelemetry/api";
import { MeterProvider, MetricReader } from "@opentelemetry/sdk-metrics";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { STANDARD_CAPACITY } from "../../src/config/capacity-presets.js";
import type { KernelExtensionContext } from "../../src/ctx/create-ctx.js";
import { createScopedSecrets } from "../../src/ctx/secrets.js";
import { serviceCaptureMs } from "../../src/dial-in/relay.js";
import { isolatedConfigFingerprint } from "../../src/extensions/effective-config.js";
import { createIsolatedBroker } from "../../src/extensions/isolated/broker.js";
import { CHILD_INGRESS_UPDATE } from "../../src/extensions/isolated/child-ingress.js";
import {
  type ChildConfigPrepare,
  type ChildInvoke,
  childConfigPrepareSchema,
  childInvokeSchema,
} from "../../src/extensions/isolated/child-protocol.js";
import {
  deviceProviderCodec,
  parseDeviceDescriptor,
  scheduledDeviceMethod,
} from "../../src/extensions/isolated/codecs/device-provider.js";
import {
  CODEC_RPC_CEILING_MS,
  CodecInvocation,
  CodecSinkBudget,
} from "../../src/extensions/isolated/codecs/index.js";
import {
  IsolatedLaneColdStart,
  LANE_COLD_START_BUDGET_MS,
} from "../../src/extensions/isolated/cold-start.js";
import { DEMAND_WINDOW_MS, ServingDemand } from "../../src/extensions/isolated/demand.js";
import {
  dispatchDeviceStep,
  runDeviceBroker,
} from "../../src/extensions/isolated/device-provider-broker.js";
import {
  ISOLATED_CALLBACK_DIAGNOSTICS,
  ISOLATED_CHILD_PAUSE_DIAGNOSTICS,
  ISOLATED_PG_ACQUIRE_DIAGNOSTICS,
  ISOLATED_STAGE_DIAGNOSTICS,
  type IsolatedCallbackDiagnostic,
  type IsolatedPgAcquireDiagnostic,
  type IsolatedStageDiagnostic,
} from "../../src/extensions/isolated/diagnostics.js";
import { LaunchScheduler } from "../../src/extensions/isolated/engine-admission.js";
import {
  LaneGroup,
  laneClassOf,
  laneSlots,
  THROTTLED_SCALE_UP,
} from "../../src/extensions/isolated/lane-groups.js";
import {
  type BrokerCall,
  type Invocation,
  IsolatedExtensionQuota,
  type IsolatedLaneOptions,
  IsolatedLanes,
  LAUNCH_RETRY_MS,
  launchPriority,
  launchRetryPauseMs,
  MAX_LAUNCH_RETRY_MS,
  NODE_BUDGET_RECHECK_MS,
  type ServingRole,
  warningWindow,
} from "../../src/extensions/isolated/lanes.js";
import { IsolationObserver } from "../../src/extensions/isolated/metrics.js";
import { PG_ACQUIRE_DROPPED_MAX } from "../../src/extensions/isolated/pg-acquire-metrics.js";
import type {
  PgLease,
  PgMultiplexerOptions,
} from "../../src/extensions/isolated/pg-multiplexer.js";
import type { PgUpstreamCredentialSource } from "../../src/extensions/isolated/pg-upstream.js";
import {
  IsolatedRpcError,
  IsolatedRpcPeer,
  MAX_ISOLATED_RPC_IN_FLIGHT,
  RpcByteChunk,
  type RpcHandler,
} from "../../src/extensions/isolated/rpc.js";
import { SupersededBeforeAdmission } from "../../src/extensions/isolated/rpc-frame.js";
import {
  ExtensionSandboxCapacityError,
  ExtensionSandboxUnconfirmedCleanupError,
  startExtensionSandbox,
} from "../../src/extensions/isolated/sandbox.js";
import { readSandboxCheck } from "../../src/extensions/isolated/sandbox-diagnostic.js";
import { ExtensionUsageCounters } from "../../src/extensions/isolated/usage.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { createLogger } from "../../src/log.js";
import { testEngineBackend } from "../helpers/engine-backend.js";

vi.mock("../../src/extensions/isolated/pg-multiplexer.js", () => ({
  PgLeaseLimitError: class extends Error {},
  startPgMultiplexer: async (options: PgMultiplexerOptions) => {
    muxOptions.push(options);
    return {
      openLane: async () => {
        let issued = 0;
        const lane = {
          closed: false,
          leases: [] as PgLease[],
          preissued: [] as { lease: PgLease; token: string }[],
          headroom: true,
        };
        dbLanes.push(lane);
        return {
          socketPath: "/gate/.s.PGSQL.5432",
          lease: (lease: PgLease) => {
            lane.leases.push(lease);
            return `lease-token-${++issued}`;
          },
          preissue: (lease: PgLease) => {
            if (!lane.headroom || lease.signal.aborted) return undefined;
            const token = `preissued-token-${++issued}`;
            lane.preissued.push({ lease, token });
            return token;
          },
          close: async () => {
            lane.closed = true;
          },
        };
      },
      stats: () => ({ backends: 0, idle: 0, borrowed: 0, waiting: 0, clients: 0 }),
      close: async () => {},
    };
  },
}));
vi.mock("../../src/extensions/isolated/sandbox.js", { spy: true });

let manifest: StaticExtensionManifest;
/** The revision's kernel-derived permission set has tables (`IsolatedLaneOptions.declaresTables`). */
let declaresTables = false;
const live = new Set<IsolatedRpcPeer>();
/** Each org lane's database socket (the mocked multiplexer's lanes), in start order. */
const dbLanes: {
  closed: boolean;
  leases: PgLease[];
  preissued: { lease: PgLease; token: string }[];
  headroom: boolean;
}[] = [];
const muxOptions: PgMultiplexerOptions[] = [];
/** Held by the host for the gate's upstream login: never sent to the child. */
const GATE_PASSWORD = "gate-only-dedicated-password";
const gateCredential: PgUpstreamCredentialSource = {
  current: () => ({ revision: 1, password: GATE_PASSWORD }),
  recover: async () => undefined,
};
const supervisors: IsolatedLanes[] = [];
let handleInvocation: RpcHandler;
let handleConfig: RpcHandler;
let beforeInitialize:
  | ((orgId: string | undefined, stderr: PassThrough) => Promise<void> | undefined)
  | undefined;

function supervisor(
  quota = new IsolatedExtensionQuota(),
  revision = "revision-a",
  onCrash = vi.fn(),
  broker: BrokerCall = async (_method, _args, invocation) => ({
    org: invocation.orgId,
    role: invocation.role,
  }),
  observer?: IsolationObserver,
  extra: Partial<IsolatedLaneOptions> = {},
) {
  const lanes = new IsolatedLanes({
    entry: "index.js",
    manifest,
    backend: testEngineBackend({ image: "test-image", socketDir: "/test-gates" }),
    package: { root: "/test-extension", files: new Map() },
    postgres: { kind: "socket", path: "/db/.s.PGSQL.5432", port: 5432 },
    credential: {
      login: "test",
      url: "postgresql://test@localhost:5432/db?host=%2Frun%2Fextension-postgres",
      database: "db",
      schema: "plugin_isolated_fixture",
      source: gateCredential,
    },
    databaseTimeouts: { statementMs: 60_000, idleInTransactionMs: 30_000 },
    session: "test-host",
    socketDir: "/test-gates",
    rls: "enforce",
    signal: new AbortController().signal,
    quota,
    revision,
    onCrash,
    cleanupFault: () => {},
    broker,
    observer,
    declaresTables,
    ...extra,
  });
  supervisors.push(lanes);
  return lanes;
}

type Request = {
  callback: string;
  invocation: string;
  args: unknown[];
};
type FixtureLane = {
  org?: string;
  peer: IsolatedRpcPeer;
  stderr: PassThrough;
  invoked: unknown[];
  scope: string;
  init: Record<string, unknown>;
};
const created: FixtureLane[] = [];

beforeEach(() => {
  manifest = { name: "isolated-fixture" } as StaticExtensionManifest;
  declaresTables = false;
  created.length = 0;
  dbLanes.length = 0;
  muxOptions.length = 0;
  beforeInitialize = undefined;
  handleConfig = () => null;
  handleInvocation = (_method, payload) => (payload as Request).args.at(0);
  vi.mocked(startExtensionSandbox).mockImplementation(async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const stderr = new PassThrough();
    const invoked: unknown[] = [];
    let finish!: () => void;
    const exited = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const peer = new IsolatedRpcPeer(input, output, {
      limits: { inFlight: MAX_ISOLATED_RPC_IN_FLIGHT },
      // as the real child sends it (childFailureDetail)
      errorDetail: (error) => (error instanceof Error ? error.message : undefined),
      onClose: () => {
        live.delete(peer);
        finish();
      },
      handle: async (method, payload, signal, terminal) => {
        if (method === "initialize") {
          const init = payload as { nonce: string; mode: string; orgId?: string };
          created.push({
            peer,
            stderr,
            invoked,
            scope: init.mode,
            init: payload as Record<string, unknown>,
            ...(init.orgId !== undefined ? { org: init.orgId } : {}),
          });
          await beforeInitialize?.(init.orgId, stderr);
          return { nonce: init.nonce, manifest, callbacks: [] };
        }
        if (method === "config.prepare" || method === "config.retire")
          return handleConfig(method, payload, signal, terminal);
        if (method === "invoke") invoked.push((payload as Request).args[0]);
        return handleInvocation(method, payload, signal, terminal);
      },
    });
    live.add(peer);
    return {
      input,
      output,
      stderr,
      exited,
      close: async () => {
        peer.close();
      },
    };
  });
});

afterEach(async () => {
  await Promise.all(supervisors.splice(0).map((lanes) => lanes.close()));
  for (const peer of live) peer.close();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** A serving preflight that never waits: its deadline has already passed. */
function preflight(quota: IsolatedExtensionQuota, orgId: string, principal: string): () => void {
  const slot = quota.admitPreflight(orgId, "api", false, principal, undefined, performance.now());
  if (slot instanceof Promise) throw new Error("Expected an immediate preflight");
  return slot;
}

function org(orgId: string, role: ServingRole = "api", signal?: AbortSignal): Invocation {
  return { orgId, role, mode: "org", signal };
}

it.each(["slow", "blocked", "withdrawn"])(
  "abandons %s warm-only capacity without restarting",
  async (kind) => {
    vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
    manifest.permissions = { hooks: ["model.request"], policyHooks: ["model.request"] };
    let allow = kind !== "blocked";
    const lanes = supervisor(undefined, undefined, undefined, undefined, undefined, {
      nodeBudget: { admits: () => allow, refresh: async () => {} },
      demand: { configuredFloor: () => 0, report() {}, forget() {}, authorize: async () => true },
    });
    await lanes.register();
    const init = gate();
    beforeInitialize = () => init.promise;
    const stop = new AbortController();
    const targets = [{ mode: "org" as const, orgId: "a", count: 1 }];
    const pass = lanes.prewarm(targets, stop.signal, "prewarm");
    await vi.advanceTimersByTimeAsync(1);
    const starts = created.length;
    if (kind === "withdrawn") await lanes.beginDrain(performance.now() + 100);
    else stop.abort();
    expect(await pass).toBe(false);
    allow = true;
    init.resolve();
    await vi.advanceTimersByTimeAsync(NODE_BUDGET_RECHECK_MS + 61000);
    expect(created.length).toBe(starts);
    expect(lanes.warmStatus(targets)).toBe(0);
  },
);
it("clears an off-minute seed at the first fully idle tick", async () => {
  vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
  await vi.advanceTimersByTimeAsync(59000);
  const lanes = supervisor(undefined, undefined, undefined, undefined, undefined, {
    demand: { configuredFloor: () => 0, report() {}, forget() {}, authorize: async () => true },
  });
  await lanes.register();
  const targets = [{ mode: "org" as const, orgId: "a", count: 1 }];
  const pass = lanes.prewarm(targets, new AbortController().signal, "prewarm");
  await vi.advanceTimersByTimeAsync(DEMAND_WINDOW_MS + 1);
  expect(await pass).toBe(true);
  expect(lanes.warmStatus(targets)).toBe(0);
});
it("counts queued demand and discards a long stream's last partial minute on idleness", () => {
  const d = new ServingDemand(0);
  d.change("stream", 1, 0);
  const end = DEMAND_WINDOW_MS + 59000;
  d.change("stream", -1, end);
  expect(d.percentile(end + DEMAND_WINDOW_MS).stream).toBe(0);
  d.change("unary", 1, end + DEMAND_WINDOW_MS);
  expect(d.idleForWindow(end + 2 * DEMAND_WINDOW_MS)).toBe(false);
});
it("fences a fair queue and delivers the shorter drain deadline to the peer", async () => {
  vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
  const quota = new IsolatedExtensionQuota(() => ({ ...STANDARD_CAPACITY, servingLanes: 1 }));
  const lanes = supervisor(quota);
  await lanes.register();
  const peer = vi.fn();
  handleInvocation = async (_m, _p, signal) =>
    new Promise((resolve) =>
      signal.addEventListener("abort", () => {
        peer(signal.reason);
        resolve(null);
      }),
    );
  const active = expect(lanes.invoke("run", [], org("a"))).rejects.toMatchObject({
    code: "draining",
  });
  await vi.advanceTimersByTimeAsync(1);
  const pending = expect(lanes.invoke("run", [], org("b"))).rejects.toMatchObject({
    code: "draining",
  });
  await vi.advanceTimersByTimeAsync(1);
  expect(quota.admission.size).toBe(1);
  const drain = lanes.beginDrain(performance.now() + 500);
  await pending;
  expect(quota.admission.size).toBe(0);
  expect(lanes.beginDrain(performance.now() + 5)).toBe(drain);
  await vi.advanceTimersByTimeAsync(5);
  expect(peer).toHaveBeenCalledWith(expect.objectContaining({ code: "draining" }));
  await Promise.all([active, drain]);
});

it.each(["deadline", "cancelled", "refused"])(
  "keeps earlier %s at both ends during drain",
  async (code) => {
    vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
    const lanes = supervisor();
    await lanes.register();
    const peer = vi.fn();
    const caller = new AbortController();
    handleInvocation = async (_m, _p, signal) =>
      new Promise((resolve) =>
        signal.addEventListener("abort", () => {
          peer(signal.reason);
          resolve(null);
        }),
      );
    const result = lanes
      .invoke("run", [], { ...org("a", "api", caller.signal), deadline: performance.now() + 50 })
      .catch((e) => e);
    await vi.advanceTimersByTimeAsync(1);
    const drain = lanes.beginDrain(performance.now() + 100);
    if (code === "cancelled") caller.abort();
    if (code === "refused") lanes.revokeOrg("a");
    await vi.advanceTimersByTimeAsync(100);
    await drain;
    expect(await result).toMatchObject({ code });
    expect(peer).toHaveBeenCalledWith(expect.objectContaining({ code }));
  },
);
it("fences staged and retiring generations and cancels only leftover calls with draining", async () => {
  vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
  const lanes = supervisor(undefined, undefined, undefined, undefined, undefined, { staged: true });
  await lanes.register();
  const targets = [{ mode: "org" as const, orgId: "a", count: 1 }];
  const warming = lanes.prewarm(targets, new AbortController().signal, "cutover");
  await vi.advanceTimersByTimeAsync(1);
  expect(await warming).toBe(true);
  expect(lanes.warmStatus(targets)).toBe(1);
  await expect(lanes.invoke("run", [], org("a"))).rejects.toMatchObject({ code: "refused" });
  lanes.activate();
  const resume = lanes.freezeDispatch();
  expect(() => lanes.assertServing()).toThrow();
  const sent = vi.fn(async () => "resumed");
  handleInvocation = sent;
  const waiting = lanes.invoke("run", ["held"], org("a"));
  await Promise.resolve();
  expect(sent).not.toHaveBeenCalled();
  resume();
  await expect(waiting).resolves.toBe("resumed");
  expect(sent).toHaveBeenCalledTimes(1);
  expect(() => lanes.assertServing()).not.toThrow();
  const finish = gate();
  const stream = gate();
  handleInvocation = async (_method, payload) => {
    const value = (payload as Request).args[0];
    await (value === "short" ? finish : stream).promise;
    return value;
  };
  const short = lanes.invoke("run", ["short"], org("a"));
  const long = lanes.invoke("run", ["long"], {
    ...org("a"),
    work: "stream",
    lease: { hardMs: 60_000 },
  });
  const cancelled = expect(long).rejects.toMatchObject({ code: "draining" });
  await vi.advanceTimersByTimeAsync(1);
  expect(created.at(-1)?.invoked).toEqual(["held", "short", "long"]);
  const deadline = performance.now() + 100;
  const done = vi.fn();
  const draining = lanes.beginDrain(deadline).then(done);
  await expect(lanes.invoke("run", [], org("a"))).rejects.toMatchObject({ code: "draining" });
  finish.resolve();
  await expect(short).resolves.toBe("short");
  await vi.advanceTimersByTimeAsync(99);
  expect(done).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  await cancelled;
  await draining;
  stream.resolve();
});

it.each(["commit", "abort"] as const)(
  "holds a real reservation across a %s freeze before sending RPC",
  async (decision) => {
    const lanes = supervisor();
    await lanes.register();
    const entered = gate();
    const ready = gate();
    beforeInitialize = async () => {
      entered.resolve();
      await ready.promise;
    };
    const wait = vi.spyOn(lanes, "waitForDecision");
    const pending = lanes.invoke("run", ["reserved"], org("a"));
    const outcome = pending.catch((error: unknown) => error);
    await entered.promise;
    const resume = lanes.freezeDispatch();
    const fresh = lanes.beforeAdmission().catch((error: unknown) => error);
    ready.resolve();
    await vi.waitFor(() => expect(wait).toHaveBeenCalledTimes(2));
    expect(created.at(-1)?.invoked).toEqual([]);
    if (decision === "commit") {
      await lanes.beginDrain(performance.now() + 1000);
      expect(await fresh).toBeInstanceOf(SupersededBeforeAdmission);
      expect(await outcome).not.toBeInstanceOf(SupersededBeforeAdmission);
      expect(await outcome).toMatchObject({ code: "draining" });
      expect(created.at(-1)?.invoked).toEqual([]);
    } else {
      resume();
      expect(await fresh).toBeUndefined();
      expect(await outcome).toBe("reserved");
      expect(created.at(-1)?.invoked).toEqual(["reserved"]);
    }
  },
);

it("rejects a reserved cold invocation before it can cross the generation fence", async () => {
  const lanes = supervisor();
  await lanes.register();
  const entered = gate();
  const ready = gate();
  beforeInitialize = async () => {
    entered.resolve();
    await ready.promise;
  };
  const pending = lanes.invoke("run", ["queued"], org("a"));
  await entered.promise;
  await lanes.beginDrain(performance.now() + 1000);
  await expect(pending).rejects.toMatchObject({ code: "draining" });
  ready.resolve();
  expect(created.at(-1)?.invoked).toEqual([]);
});

it("refreshes the policy floor on sparse calls and forgets the group after an idle window", async () => {
  vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
  manifest.permissions = { hooks: ["model.request"], policyHooks: ["model.request"] };
  const report = vi.fn();
  const lanes = supervisor(undefined, undefined, undefined, undefined, undefined, {
    demand: { configuredFloor: () => 0, report, forget() {}, authorize: async () => true },
  });
  await lanes.register();
  const sample = { mode: "org" as const, orgId: "a", demand: { unary: 0, stream: 0 } };
  const targets = lanes.startupWarmTargets([sample], 2);
  expect(targets).toEqual([{ mode: "org", orgId: "a", count: 1 }]);
  const warming = lanes.prewarm(targets, new AbortController().signal, "prewarm");
  await vi.advanceTimersByTimeAsync(1);
  await expect(warming).resolves.toBe(true);
  const original = created.at(-1);
  await vi.advanceTimersByTimeAsync(DEMAND_WINDOW_MS - 100);
  expect(original && live.has(original.peer)).toBe(true);
  await expect(lanes.invoke("run", ["first"], org("a"))).resolves.toBe("first");
  expect(created.at(-1)).toBe(original);
  await vi.advanceTimersByTimeAsync(DEMAND_WINDOW_MS - 100);
  expect(lanes.warmTargets()).toEqual(targets);
  await vi.advanceTimersByTimeAsync(STANDARD_CAPACITY.idleReapMs + 60_001);
  expect(lanes.warmTargets()).toEqual([]);
  expect(report).toHaveBeenCalled();
  report.mockClear();
  await vi.advanceTimersByTimeAsync(60_001);
  expect(report).not.toHaveBeenCalled();
  await expect(lanes.invoke("run", ["again"], org("a"))).resolves.toBe("again");
  expect(created.at(-1)).not.toBe(original);
  lanes.revokeOrg("a");
  await vi.advanceTimersByTimeAsync(STANDARD_CAPACITY.idleReapMs + 1);
  expect(lanes.warmTargets()).toEqual([]);
});

it("prewarms an org group without dispatching work and stops sampling on revocation", async () => {
  vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
  const report = vi.fn();
  const forget = vi.fn();
  const authorize = vi.fn(async () => true);
  const lanes = supervisor(undefined, undefined, undefined, undefined, undefined, {
    demand: { configuredFloor: () => 0, report, forget, authorize },
  });
  await lanes.register();
  const warm = lanes.prewarm(
    [{ mode: "org", orgId: "a", count: 1 }],
    new AbortController().signal,
    "prewarm",
  );
  await vi.advanceTimersByTimeAsync(1);
  await expect(warm).resolves.toBe(true);
  expect(authorize).toHaveBeenCalledWith(expect.objectContaining({ orgId: "a" }), true);
  expect(lanes.warmTargets()).toEqual([{ mode: "org", orgId: "a", count: 1 }]);
  await vi.advanceTimersByTimeAsync(STANDARD_CAPACITY.idleReapMs + 1);
  expect(lanes.warmTargets()).toHaveLength(1);
  await expect(lanes.invoke("run", ["warm"], org("a"))).resolves.toBe("warm");
  expect(created.filter((lane) => lane.org === "a")).toHaveLength(1);
  lanes.revokeOrg("a");
  await vi.advanceTimersByTimeAsync(1);
  expect(lanes.warmTargets()).toEqual([]);
  expect(forget).toHaveBeenCalledWith("a");
  report.mockClear();
  await vi.advanceTimersByTimeAsync(60_001);
  expect(report).not.toHaveBeenCalled();
});

it("drops an org's pending warm authorization and waits for the other org", async () => {
  const a = gate();
  const b = gate();
  const authorize = vi.fn(async ({ orgId }: { orgId?: string | undefined }) => {
    await (orgId === "a" ? a.promise : b.promise);
    return true;
  });
  const lanes = supervisor(undefined, undefined, undefined, undefined, undefined, {
    demand: { configuredFloor: () => 0, report() {}, forget() {}, authorize },
  });
  await lanes.register();
  const warm = lanes.prewarm(
    [
      { mode: "org", orgId: "a", count: 1 },
      { mode: "org", orgId: "b", count: 1 },
    ],
    new AbortController().signal,
    "cutover",
  );
  let finished = false;
  void warm.then(() => {
    finished = true;
  });
  await vi.waitFor(() => expect(authorize).toHaveBeenCalledTimes(2));
  lanes.revokeOrg("a");
  a.resolve();
  await Promise.resolve();
  expect(finished).toBe(false);
  b.resolve();
  await expect(warm).resolves.toBe(true);
  expect(created.filter((lane) => lane.org === "a")).toHaveLength(0);
  expect(lanes.warmTargets()).toEqual([{ mode: "org", orgId: "b", count: 1 }]);
});

it("accepts bounded CPU counter deltas and keeps startup checks separate", () => {
  const stream = new PassThrough();
  const record = vi.fn();
  let now = 0;
  const check = readSandboxCheck(stream, record, () => now);
  stream.write("capybara-cpu-v2 1000000 10000 ");
  stream.write("1000 5000 10000\n");
  stream.write("capybara-cpu-v2 2000000 999999 999999 5000 10000\n");
  expect(record).not.toHaveBeenCalled();
  now = 1000;
  stream.write("x".repeat(10_000));
  // 250 ms of CPU over 1 s at half a CPU, and 200 ms of the second throttled
  stream.write("\ncapybara-cpu-v2 2000000 260000 201000 5000 10000\n");
  expect(record).toHaveBeenCalledExactlyOnceWith({ cpu: 0.5, throttled: 0.2 }, 1000);
  now = 2000;
  // the former six-field line, and implausible CPU, are ignored
  stream.write("capybara-cpu-v1 3000000 270000 30 25 50000 100000\n");
  stream.write("capybara-cpu-v2 3000000 9999999 201000 5000 10000\n");
  expect(record).toHaveBeenCalledTimes(1);
  stream.write(
    "The extension sandbox failed its mandatory Linux isolation check: cpu_limit (cpu.max=50000 100000).\n",
  );
  expect(check()).toEqual({ name: "cpu_limit", observed: "cpu.max=50000 100000" });
});

it("reports throttled time per elapsed time, the same at any CFS period (#1519 review M1)", () => {
  const record = vi.fn();
  for (const [quota, period] of [
    [5_000, 10_000],
    [50_000, 100_000],
  ]) {
    const stream = new PassThrough();
    let now = 0;
    readSandboxCheck(stream, record, () => now);
    stream.write(`capybara-cpu-v2 1000000 0 0 ${quota} ${period}\n`);
    now = 1000;
    // 30 ms throttled in one second: 3% of the time, however many periods it was spread over
    stream.write(`capybara-cpu-v2 2000000 100000 30000 ${quota} ${period}\n`);
  }
  expect(record.mock.calls).toEqual([
    [{ cpu: 0.2, throttled: 0.03 }, 1000],
    [{ cpu: 0.2, throttled: 0.03 }, 1000],
  ]);
});

it("clamps a throttled share above the elapsed time to the whole interval (#2221 re-review)", () => {
  const stream = new PassThrough();
  const record = vi.fn();
  let now = 0;
  readSandboxCheck(stream, record, () => now);
  stream.write("capybara-cpu-v2 1000000 0 0 5000 10000\n");
  now = 1000;
  // 2.5 s throttled reported over 1 s: counted as fully throttled, not dropped
  stream.write("capybara-cpu-v2 2000000 400000 2500000 5000 10000\n");
  expect(record).toHaveBeenCalledExactlyOnceWith({ cpu: 0.8, throttled: 1 }, 1000);
});

it("does not debit a new demand history when a revoked reservation finishes", async () => {
  vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
  const report = vi.fn();
  const lanes = supervisor(undefined, undefined, undefined, undefined, undefined, {
    demand: { configuredFloor: () => 0, report, forget() {}, authorize: async () => true },
  });
  await lanes.register();
  const entered = gate();
  const oldRelease = gate();
  const nextRelease = gate();
  handleInvocation = async (_method, payload) => {
    if ((payload as Request).args[0] === "old") {
      entered.resolve();
      await oldRelease.promise;
    } else {
      await nextRelease.promise;
    }
  };
  await vi.advanceTimersByTimeAsync(59_000);
  const old = lanes.invoke("run", ["old"], org("a")).catch(() => {});
  await entered.promise;
  lanes.revokeOrg("a");
  const next = lanes.invoke("run", ["next"], org("a"));
  try {
    await old;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(report).toHaveBeenCalledWith([
      { mode: "org", orgId: "a", demand: { unary: 1, stream: 0 } },
    ]);
  } finally {
    oldRelease.resolve();
    nextRelease.resolve();
    await next;
  }
});

it("evicts the least recently used idle lane when a fifth organization arrives", async () => {
  const lanes = supervisor(
    new IsolatedExtensionQuota(() => ({ ...STANDARD_CAPACITY, servingLanes: 4 })),
  );
  await lanes.register();
  for (const name of ["a", "b", "c", "d", "a", "e"]) {
    await expect(lanes.invoke("run", [name], org(name))).resolves.toBe(name);
  }
  expect(created.filter((lane) => lane.scope === "org").map((lane) => lane.org)).toEqual([
    "a",
    "b",
    "c",
    "d",
    "e",
  ]);
  expect(created.filter((lane) => live.has(lane.peer)).map((lane) => lane.org)).toEqual([
    "a",
    "c",
    "d",
    "e",
  ]);
});

it("asks the child for a traced call's pauses only while someone listens (#1519)", async () => {
  const lanes = supervisor();
  await lanes.register();
  const frames: Record<string, unknown>[] = [];
  handleInvocation = async (_method, payload) => {
    const frame = payload as Record<string, unknown>;
    frames.push(frame);
    return frame.diagnostics === true
      ? { value: "answer", childPause: { loopMaxMs: 31, gcMs: 4, gcCount: 2 } }
      : "answer";
  };
  const traced = { ...org("a"), diagnosticCallId: "call-1" };
  // Without a subscriber nothing is asked and the reply is the value.
  await expect(lanes.invoke("run", ["plain"], traced)).resolves.toBe("answer");
  const events: unknown[] = [];
  const sink = (event: unknown) => events.push(event);
  const pauses = channel(ISOLATED_CHILD_PAUSE_DIAGNOSTICS);
  pauses.subscribe(sink);
  try {
    await expect(lanes.invoke("run", ["traced"], traced)).resolves.toBe("answer");
    // An untraced call is not asked even while someone listens.
    await expect(lanes.invoke("run", ["untraced"], org("a"))).resolves.toBe("answer");
  } finally {
    pauses.unsubscribe(sink);
  }
  expect(frames.map((frame) => frame.diagnostics)).toEqual([undefined, true, undefined]);
  expect(events).toEqual([{ callId: "call-1", loopMaxMs: 31, gcMs: 4, gcCount: 2 }]);
});

it("stamps the kernel's own work from the preflight's end to the send, only for a traced call (#2308)", async () => {
  const lanes = supervisor();
  await lanes.register();
  handleInvocation = async () => "answer";
  // the first call starts the lane; the traced one runs on it warm
  await lanes.invoke("run", [], org("a"));
  const events: IsolatedStageDiagnostic[] = [];
  const sink = (event: unknown) => events.push(event as IsolatedStageDiagnostic);
  const stages = channel(ISOLATED_STAGE_DIAGNOSTICS);
  stages.subscribe(sink);
  const scopeAt = performance.timeOrigin + performance.now();
  try {
    await lanes.invoke("run", ["traced"], {
      ...org("a"),
      diagnosticCallId: "call-2308",
      diagnosticScopeAt: scopeAt,
    });
    await lanes.invoke("run", ["untraced"], org("a"));
  } finally {
    stages.unsubscribe(sink);
  }
  const of = (name: string) => events.filter((event) => event.stage === name);
  expect(events.every((event) => event.callId === "call-2308")).toBe(true);
  const [scope] = of("invoke-scope");
  const [entry] = of("invoke-entry");
  const [admission] = of("admission");
  const [bind] = of("lane-bind");
  expect([scope, entry, bind].every((stage) => stage?.waitMs === null)).toBe(true);
  expect(scope?.startedAt).toBe(scopeAt);
  // contiguous: scope, then entry up to the admission, then the bind from it to the send
  expect(entry?.startedAt).toBe(scope?.endedAt);
  expect(entry?.endedAt).toBeLessThanOrEqual(admission?.startedAt ?? 0);
  expect(bind?.startedAt).toBeGreaterThanOrEqual(admission?.endedAt ?? Infinity);
  expect(bind?.endedAt).toBeGreaterThanOrEqual(bind?.startedAt ?? Infinity);
  for (const fingerprint of of("config-fingerprint")) {
    expect(fingerprint.startedAt).toBeGreaterThanOrEqual(bind?.startedAt ?? Infinity);
    expect(fingerprint.endedAt).toBeLessThanOrEqual(bind?.endedAt ?? 0);
  }
});

it("binds a database lease to the call's kernel-derived principal (#1519)", async () => {
  const lanes = supervisor();
  await lanes.register();
  handleInvocation = async (_method, payload) => {
    const { invocation } = payload as Request;
    const lane = created.at(-1);
    if (!lane) throw new Error("Expected a serving lane");
    return lane.peer.call("db.lease", { invocation, args: [] });
  };
  await lanes.invoke("run", [], { ...org("a"), admission: { accountId: "member" } });
  await lanes.invoke("run", [], org("a"));
  await lanes.invoke("run", [], {
    ...org("a"),
    admission: { accountId: "member", connectionId: "inbound" },
  });
  // borrows rotate between these principals of org a; a child's frame cannot name one
  expect(dbLanes[0]?.leases.map(({ orgId, principal }) => [orgId, principal])).toEqual([
    ["a", "account:member"],
    ["a", "service"],
    ["a", "connection:inbound"],
  ]);
});

it("gives an org lane lease tokens bound to a live call and never the database password", async () => {
  const lanes = supervisor();
  await lanes.register();
  let handle = "";
  handleInvocation = async (_method, payload) => {
    const { invocation } = payload as Request;
    handle = invocation;
    const lane = created.at(-1);
    if (!lane) throw new Error("Expected a serving lane");
    await expect(
      lane.peer.call("db.lease", { invocation: "invented", args: [] }),
    ).rejects.toMatchObject({ code: "refused" });
    await expect(lane.peer.call("db.lease", { invocation, args: ["extra"] })).rejects.toMatchObject(
      { code: "refused" },
    );
    return [
      await lane.peer.call("db.lease", { invocation, args: [] }),
      await lane.peer.call("db.lease", { invocation, args: [] }),
    ];
  };
  await expect(lanes.invoke("run", [], org("a"))).resolves.toEqual([
    "lease-token-1",
    "lease-token-2",
  ]);
  const lane = created.find((entry) => entry.org === "a");
  if (!lane) throw new Error("Expected the org lane");
  // each lease is the lane's org and the call's signal, which ended with the call
  const [dbLane] = dbLanes;
  expect(dbLane?.leases.map((lease) => lease.orgId)).toEqual(["a", "a"]);
  expect(dbLane?.leases.every((lease) => lease.signal.aborted)).toBe(true);
  // a settled call's handle leases nothing
  await expect(lane.peer.call("db.lease", { invocation: handle, args: [] })).rejects.toMatchObject({
    code: "refused",
  });
  // the multiplexer gets the host's credential source and the extension's schema; the child's
  // endpoint and sandbox carry no password
  expect(muxOptions).toHaveLength(1);
  expect(muxOptions[0]?.credential.current().password).toBe(GATE_PASSWORD);
  expect(muxOptions[0]?.schema).toBe("plugin_isolated_fixture");
  expect(muxOptions[0]?.limits()).toMatchObject({
    statementTimeoutMs: 60_000,
    idleInTransactionMs: 30_000,
  });
  expect(lane.init.db).toEqual({
    login: "test",
    url: "postgresql://test@localhost:5432/db?host=%2Frun%2Fextension-postgres",
  });
  expect(JSON.stringify(created.map((entry) => entry.init))).not.toContain(GATE_PASSWORD);
  expect(JSON.stringify(vi.mocked(startExtensionSandbox).mock.calls)).not.toContain(GATE_PASSWORD);
  // a deployment lane has no database socket
  handleInvocation = async (_method, payload) => {
    const { invocation } = payload as Request;
    const deployment = created.at(-1);
    return deployment?.peer
      .call("db.lease", { invocation, args: [] })
      .catch((error: { code?: string }) => error.code);
  };
  await expect(lanes.invoke("run", [], { mode: "deployment", role: "api" })).resolves.toBe(
    "refused",
  );
  // one multiplexer for the revision, one database socket per org lane
  expect(muxOptions).toHaveLength(1);
  expect(dbLanes).toHaveLength(1);
});

describe("an invocation's first database lease, sent with its request (#1519)", () => {
  /** A child that uses the token its request carried, or asks once with `db.lease`. */
  function databaseChild(frames: ChildInvoke[], second = false) {
    handleInvocation = async (_method, payload) => {
      const frame = payload as ChildInvoke;
      frames.push(frame);
      expect(childInvokeSchema.safeParse(payload).success).toBe(true);
      const lane = created.at(-1);
      if (!lane) throw new Error("Expected a serving lane");
      const ask = () => lane.peer.call("db.lease", { invocation: frame.invocation, args: [] });
      const first = frame.dbLease ?? (await ask());
      return second ? [first, await ask()] : [first];
    };
  }

  it("issues a traced warm call's first lease with the request and the second by callback", async () => {
    declaresTables = true;
    const lanes = supervisor();
    await lanes.register();
    const frames: ChildInvoke[] = [];
    databaseChild(frames, true);
    const callbacks: IsolatedCallbackDiagnostic[] = [];
    const sink = (event: unknown) => callbacks.push(event as IsolatedCallbackDiagnostic);
    channel(ISOLATED_CALLBACK_DIAGNOSTICS).subscribe(sink);
    try {
      // cold, then warm and traced
      await lanes.invoke("run", [], org("a"));
      const traced = {
        ...org("a"),
        admission: { accountId: "member" },
        diagnosticCallId: "call-db",
      };
      await expect(lanes.invoke("run", [], traced)).resolves.toEqual([
        "preissued-token-3",
        "lease-token-4",
      ]);
    } finally {
      channel(ISOLATED_CALLBACK_DIAGNOSTICS).unsubscribe(sink);
    }
    const [dbLane] = dbLanes;
    if (!dbLane) throw new Error("Expected the org lane's database socket");
    expect(frames.map((frame) => frame.dbLease)).toEqual([
      "preissued-token-1",
      "preissued-token-3",
    ]);
    // the pre-issued lease is the one the callback would issue: org, principal, call id, signal
    const preissued = dbLane.preissued[1]?.lease;
    expect(preissued).toMatchObject({
      orgId: "a",
      principal: "account:member",
      diagnosticCallId: "call-db",
    });
    expect(dbLane.leases[1]).toMatchObject({ orgId: "a", principal: "account:member" });
    expect(preissued?.signal).toBe(dbLane.leases[1]?.signal);
    // both died with their call: the multiplexer refuses their tokens and closes their connections
    expect(dbLane.preissued.every(({ lease }) => lease.signal.aborted)).toBe(true);
    expect(callbacks.filter((event) => event.method === "db.lease")).toEqual([]);
  });

  it("issues none for a revision without tables, a deployment lane or a lane without headroom", async () => {
    // the author's migrations.tables annotation alone is not the reviewed permission set
    manifest.tables = ["notes"];
    const lanes = supervisor();
    await lanes.register();
    const frames: ChildInvoke[] = [];
    databaseChild(frames);
    await expect(lanes.invoke("run", [], org("a"))).resolves.toEqual(["lease-token-1"]);
    declaresTables = true;
    const tables = supervisor(undefined, "revision-tables");
    await tables.register();
    handleInvocation = async (_method, payload) => {
      frames.push(payload as ChildInvoke);
      return null;
    };
    await tables.invoke("run", [], { mode: "deployment", role: "api" });
    // a provider probe may hold no lease at all
    await tables.invoke("run", [], { ...org("b"), providerProbe: true });
    const busy = dbLanes.at(-1);
    if (!busy) throw new Error("Expected the org lane's database socket");
    busy.headroom = false;
    await tables.invoke("run", [], org("b"));
    expect(frames.map((frame) => frame.dbLease)).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
    // checkout waits are asked for on an org lane of a revision with tables only
    expect(frames.map((frame) => frame.pgAcquire)).toEqual([undefined, undefined, true, true]);
    expect(dbLanes.flatMap((lane) => lane.preissued)).toEqual([]);
  });

  it("issues none for a device control, one for the exec it controls", async () => {
    declaresTables = true;
    const lanes = supervisor();
    await lanes.register();
    const frames: ChildInvoke[] = [];
    handleInvocation = async (_method, payload) => {
      frames.push(payload as ChildInvoke);
      return null;
    };
    await lanes.invoke("device-provider.exec", [], {
      ...org("a"),
      work: "stream",
      lease: { hardMs: 60_000 },
      deviceWork: "exec",
    });
    await lanes.invoke("device-provider.stopTree", [], { ...org("a"), deviceWork: "stopTree" });
    expect(frames.map((frame) => [frame.callback, frame.dbLease, frame.pgAcquire])).toEqual([
      ["device-provider.exec", "preissued-token-1", true],
      ["device-provider.stopTree", undefined, undefined],
    ]);
  });

  it("issues none for a model transfer, one for a plain call on the same lane", async () => {
    declaresTables = true;
    const sha512 = "a".repeat(128);
    manifest = {
      name: "model-fake",
      version: "1.0.0",
      provides: ["model-provider@2"],
    } as unknown as StaticExtensionManifest;
    const lanes = supervisor(undefined, undefined, undefined, undefined, undefined, {
      modelProvider: { sha512, warmRole: "api" },
    });
    await lanes.register();
    const frames: ChildInvoke[] = [];
    handleInvocation = async (_method, payload) => {
      frames.push(payload as ChildInvoke);
      return null;
    };
    const model = {
      method: "model.embed",
      sha512,
      confirm: async () => {},
      read: (payload: unknown) => payload,
      settle: async () => {},
    };
    await lanes.invoke("model-provider.embed", [], { ...org("a"), model });
    await lanes.invoke("run", [], org("a"));
    expect(frames.map((frame) => [frame.callback, frame.dbLease, frame.pgAcquire])).toEqual([
      ["model-provider.embed", undefined, undefined],
      ["run", "preissued-token-1", true],
    ]);
  });

  it("keys model lanes only by a reviewed digest of a model-only revision", async () => {
    const model = (sha512: string, provides: string[]) => {
      manifest = {
        name: "any-model",
        version: "1.0.0",
        provides,
      } as unknown as StaticExtensionManifest;
      return () =>
        supervisor(undefined, undefined, undefined, undefined, undefined, {
          modelProvider: { sha512, warmRole: "api" },
        });
    };
    expect(model("a".repeat(128), ["model-provider@2"])().modelDigest).toBe("a".repeat(128));
    for (const sha512 of ["", "bad", "A".repeat(128), "a".repeat(127)])
      expect(model(sha512, ["model-provider@2"])).toThrow();
    for (const provides of [[], ["context@1"], ["model-provider@2", "context@1"]])
      expect(model("a".repeat(128), provides)).toThrow();
    // a model lane's call must carry the lanes' digest
    const lanes = model("b".repeat(128), ["model-provider@2"])();
    await lanes.register();
    handleInvocation = async () => null;
    await expect(
      lanes.invoke("model-provider.embed", [], {
        ...org("a"),
        model: {
          method: "model.embed",
          sha512: "c".repeat(128),
          confirm: async () => {},
          read: (payload: unknown) => payload,
          settle: async () => {},
        },
      }),
    ).rejects.toMatchObject({ code: "refused" });
  });

  it("issues none when the call is refused or cancelled before dispatch", async () => {
    declaresTables = true;
    const lanes = supervisor();
    await lanes.register();
    const frames: ChildInvoke[] = [];
    databaseChild(frames);
    const cancelled = new AbortController();
    cancelled.abort();
    await expect(lanes.invoke("run", [], org("a", "api", cancelled.signal))).rejects.toMatchObject({
      code: "cancelled",
    });
    // an invalid role never reaches admission
    await expect(
      lanes.invoke("run", [], { ...org("a"), role: "nobody" as ServingRole }),
    ).rejects.toMatchObject({ code: "refused" });
    expect(frames).toEqual([]);
    expect(dbLanes.flatMap((lane) => lane.preissued)).toEqual([]);
  });

  it("ends an unused pre-issued lease when the call's grant is revoked", async () => {
    declaresTables = true;
    const lanes = supervisor();
    await lanes.register();
    const grant = new AbortController();
    const received = gate();
    handleInvocation = async (_method, payload, signal) => {
      expect((payload as ChildInvoke).dbLease).toBe("preissued-token-1");
      received.resolve();
      await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
      return null;
    };
    const running = lanes.invoke("run", [], org("a", "api", grant.signal)).catch((e) => e);
    await received.promise;
    const lease = dbLanes[0]?.preissued[0]?.lease;
    expect(lease?.signal.aborted).toBe(false);
    // a grant revocation (org or plugin) and a caller abort both end the bound call's signal
    grant.abort(new Error("revoked"));
    expect(lease?.signal.aborted).toBe(true);
    await running;
    expect(dbLanes[0]?.leases).toEqual([]);
  });

  it("keeps the pre-issued token out of the caller's error, the warn log and diagnostics", async () => {
    declaresTables = true;
    const reported: unknown[] = [];
    const lanes = supervisor(undefined, undefined, undefined, undefined, undefined, {
      onHandlerFailed: (report) => reported.push(report),
    });
    await lanes.register();
    handleInvocation = () => {
      throw new Error("the query failed");
    };
    const events: unknown[] = [];
    const sink = (event: unknown) => events.push(event);
    const names = [ISOLATED_CALLBACK_DIAGNOSTICS, ISOLATED_CHILD_PAUSE_DIAGNOSTICS];
    for (const name of names) channel(name).subscribe(sink);
    let error: unknown;
    try {
      error = await lanes
        .invoke("tool:lookup", [], { ...org("a"), diagnosticCallId: "call-x" })
        .catch((e: unknown) => e);
    } finally {
      for (const name of names) channel(name).unsubscribe(sink);
    }
    const token = dbLanes[0]?.preissued[0]?.token;
    expect(token).toBe("preissued-token-1");
    expect(error).toMatchObject({ code: "failed" });
    expect(reported).toHaveLength(1);
    const seen = JSON.stringify([String(error), error, reported, events]);
    expect(seen).not.toContain(token);
    expect(seen).not.toContain("preissued-token");
  });
});

it("waits for a serving lane while running setup in the reserved slot", async () => {
  const lanes = supervisor(
    new IsolatedExtensionQuota(() => ({ ...STANDARD_CAPACITY, servingLanes: 4 })),
  );
  await lanes.register();
  const started = gate();
  const release = gate();
  let serving = 0;
  handleInvocation = async (_method, payload) => {
    const [arg] = (payload as Request).args;
    if (arg === "hold") {
      if (++serving === 4) started.resolve();
      await release.promise;
    }
    return arg;
  };
  const active = ["a", "b", "c", "d"].map((name) => lanes.invoke("run", ["hold"], org(name)));
  const fifth = lanes.invoke("run", ["fifth"], org("e"));
  const result = expect(fifth).resolves.toBe("fifth");
  await started.promise;
  try {
    await expect(
      lanes.invoke("setup.check:probe", ["setup"], { mode: "setupCheck" }),
    ).resolves.toBe("setup");
    expect(created.some((lane) => lane.org === "e")).toBe(false);
  } finally {
    release.resolve();
  }
  await Promise.all(active);
  await result;
});

it("publishes each traced callback's arrival, admission and settlement for diagnostics", async () => {
  const lanes = supervisor();
  await lanes.register();
  handleInvocation = async (_method, payload) => {
    const { invocation } = payload as Request;
    const lane = created.at(-1);
    if (!lane) throw new Error("Expected a serving lane");
    return lane.peer.call("broker.scope", { invocation, args: [] });
  };
  const events: IsolatedCallbackDiagnostic[] = [];
  const diagnostics = channel(ISOLATED_CALLBACK_DIAGNOSTICS);
  const observe = (event: unknown) => events.push(event as IsolatedCallbackDiagnostic);
  diagnostics.subscribe(observe);
  try {
    await lanes.invoke("run", ["untraced"], org("a"));
    expect(events).toEqual([]);
    await lanes.invoke("run", ["traced"], { ...org("a"), diagnosticCallId: "call-1" });
  } finally {
    diagnostics.unsubscribe(observe);
  }
  expect(events).toEqual([
    expect.objectContaining({ callId: "call-1", method: "broker.scope", ok: true }),
  ]);
  const [event] = events;
  if (!event?.dispatchedAt) throw new Error("Expected an admitted callback");
  expect(event.arrivedAt).toBeLessThanOrEqual(event.dispatchedAt);
  expect(event.dispatchedAt).toBeLessThanOrEqual(event.settledAt);
});

it("serves a light principal's callbacks ahead of a saturating one and drops waiting ones on cancel", async () => {
  let now = 0;
  let timer: (() => void) | undefined;
  const quota = new IsolatedExtensionQuota(undefined, {
    now: () => now,
    // The replica's event loop stays above the 60% target throughout.
    utilization: () => 0.9,
    setTimer: (run) => {
      timer = run;
      return run;
    },
    clearTimer: () => {
      timer = undefined;
    },
  });
  const lanes = supervisor(quota);
  await lanes.register();
  handleInvocation = async (_method, payload) => {
    const { invocation, args } = payload as Request;
    const lane = created.at(-1);
    if (!lane) throw new Error("Expected a serving lane");
    const count = Number(args[1]);
    await Promise.all(
      Array.from({ length: count }, () => lane.peer.call("broker.scope", { invocation, args: [] })),
    );
    return args[0];
  };
  const as = (accountId: string, signal?: AbortSignal): Invocation => ({
    ...org("a", "api", signal),
    admission: { accountId },
  });
  // One window of twenty heavy callbacks (over CALLBACK_MIN_RATE, so the rate is controlled),
  // then the window closes above the target.
  await expect(lanes.invoke("run", ["warm", 20], as("heavy"))).resolves.toBe("warm");
  now += 250;
  // 80% of 20 is 16 per window, all of it the heavy principal's share: four of twenty wait.
  const heavy = lanes.invoke("run", ["heavy", 20], as("heavy"));
  await vi.waitFor(() => expect(quota.waitingCallbacks).toBe(4));
  // A member's callback is within its share and runs while the heavy ones wait.
  await expect(lanes.invoke("run", ["member", 1], as("member"))).resolves.toBe("member");
  expect(quota.waitingCallbacks).toBe(4);
  now += 250;
  timer?.();
  await expect(heavy).resolves.toBe("heavy");
  expect(quota.waitingCallbacks).toBe(0);
  // A call that ends while its callbacks wait takes them out of the queue.
  const controller = new AbortController();
  const cancelled = lanes.invoke("run", ["cancelled", 20], as("heavy", controller.signal));
  await vi.waitFor(() => expect(quota.waitingCallbacks).toBeGreaterThan(0));
  controller.abort();
  await expect(cancelled).rejects.toBeDefined();
  await vi.waitFor(() => expect(quota.waitingCallbacks).toBe(0));
});

it("caps the dominant principal's calls while the replica is saturated and lets a member through", async () => {
  let now = 0;
  const quota = new IsolatedExtensionQuota(undefined, {
    now: () => now,
    // The replica's event loop stays above the 60% target.
    utilization: () => 0.9,
  });
  const lanes = supervisor(quota);
  await lanes.register();
  const release = gate();
  const started: string[] = [];
  handleInvocation = async (_method, payload) => {
    const [name] = (payload as Request).args as [string];
    started.push(name);
    if (name.startsWith("heavy") || name === "member-held") await release.promise;
    return name;
  };
  const as = (accountId: string): Invocation => ({ ...org("a"), admission: { accountId } });
  // A member keeps one call in flight: the heavy principal is not alone on the extension.
  const held = lanes.invoke("run", ["member-held"], as("member"));
  const heavy = ["heavy-1", "heavy-2", "heavy-3"].map((name) =>
    lanes.invoke("run", [name], as("heavy")),
  );
  await vi.waitFor(() => expect(started).toHaveLength(4));
  // A window closes above the target: the heavy principal holds 3 of the 4 reserved calls, so
  // its cap falls from 8 to 6 while it dominates.
  now += 250;
  heavy.push(
    ...["heavy-4", "heavy-5", "heavy-6", "heavy-7"].map((name) =>
      lanes.invoke("run", [name], as("heavy")),
    ),
  );
  // Dominant now, its starts are also paced (#1519): heavy-4 starts at once, the next one only
  // after a pacing interval on the saturation clock, which this test moves by hand.
  await vi.waitFor(() => expect(started).toHaveLength(5));
  await expect(lanes.invoke("run", ["member"], as("member"))).resolves.toBe("member");
  expect(started).not.toContain("heavy-5");
  // Its previous window's 3 starts give a budget of 4 (62.5 ms apart) in this window.
  now += 70;
  await vi.waitFor(() => expect(started).toContain("heavy-5"));
  expect(started).not.toContain("heavy-6");
  now += 70;
  await vi.waitFor(() => expect(started).toContain("heavy-6"));
  // Still in the same window, its cap of 6 holds heavy-7 back whatever the pacing allows.
  await expect(lanes.invoke("run", ["member-2"], as("member"))).resolves.toBe("member-2");
  expect(started).not.toContain("heavy-7");
  release.resolve();
  await vi.waitFor(() => {
    now += 250;
    expect(started).toContain("heavy-7");
  });
  await expect(Promise.all(heavy)).resolves.toHaveLength(7);
  await expect(held).resolves.toBe("member-held");
  expect(started).toContain("heavy-7");
});

it("binds invocation handles to their admitted organization and serving role", async () => {
  const lanes = supervisor();
  await lanes.register();
  let firstHandle = "";
  const started = gate();
  const finish = gate();
  handleInvocation = async (_method, payload) => {
    const { invocation, args } = payload as Request;
    const [name, mode] = args;
    const lane = created.at(-1);
    if (!lane) throw new Error("Expected a serving lane");
    const call = (handle: string) =>
      lane.peer.call("broker.scope", { invocation: handle, args: [] });
    if (mode === "save") {
      firstHandle = invocation;
      started.resolve();
      await finish.promise;
    }
    if (mode === "probe") {
      await expect(call("invented")).rejects.toMatchObject({ code: "refused" });
      if (name === "third")
        await expect(call(firstHandle)).rejects.toMatchObject({ code: "refused" });
      else await expect(call(firstHandle)).resolves.toEqual({ org: "a", role: "api" });
      await expect(
        lane.peer.call("broker.scope", { invocation, args: [], orgId: "forged" }),
      ).rejects.toMatchObject({ code: "refused" });
    }
    return call(invocation).then((scope) => ({ name, scope }));
  };
  const firstCall = lanes.invoke("run", ["first", "save"], org("a"));
  await started.promise;
  try {
    await expect(lanes.invoke("run", ["second", "probe"], org("a", "worker"))).resolves.toEqual({
      name: "second",
      scope: { org: "a", role: "worker" },
    });
    await expect(lanes.invoke("run", ["third", "probe"], org("b"))).resolves.toEqual({
      name: "third",
      scope: { org: "b", role: "api" },
    });
  } finally {
    finish.resolve();
  }
  await expect(firstCall).resolves.toEqual({ name: "first", scope: { org: "a", role: "api" } });
  const first = created.find((lane) => lane.org === "a");
  if (!first) throw new Error("Expected the first serving lane");
  await expect(
    first.peer.call("broker.scope", { invocation: firstHandle, args: [] }),
  ).rejects.toMatchObject({ code: "refused" });
});

describe("calls follow long-lived signals only while they run", () => {
  const listeners = (signal: AbortSignal) => getEventListeners(signal, "abort").length;

  function waitingBroker() {
    const entered = gate();
    let seen: AbortSignal | undefined;
    const broker: BrokerCall = async (method, _args, invocation, signal) => {
      if (method !== "broker.wait") return { org: invocation.orgId, role: invocation.role };
      seen = signal;
      entered.resolve();
      await new Promise((_resolve, reject) =>
        signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
      );
    };
    handleInvocation = async (_method, payload) => {
      const { invocation, args } = payload as Request;
      const lane = created.at(-1);
      if (!lane) throw new Error("Expected a serving lane");
      return lane.peer.call(args[0] === "wait" ? "broker.wait" : "broker.scope", {
        invocation,
        args: [],
      });
    };
    return { broker, entered, signal: () => seen };
  }

  it("aborts an in-flight callback at once when the grant is revoked, then lets the grant go", async () => {
    const b = waitingBroker();
    const lanes = supervisor(undefined, undefined, undefined, b.broker);
    await lanes.register();
    const grant = new AbortController();
    await expect(lanes.invoke("run", ["scope"], org("a", "api", grant.signal))).resolves.toEqual({
      org: "a",
      role: "api",
    });
    expect(listeners(grant.signal)).toBe(0);

    const call = lanes.invoke("run", ["wait"], org("a", "api", grant.signal));
    const settled = call.catch((error: unknown) => error);
    await b.entered.promise;
    expect(listeners(grant.signal)).toBeGreaterThan(0);
    grant.abort(new Error("revoked"));
    expect(b.signal()?.aborted).toBe(true);
    expect(await settled).toBeInstanceOf(Error);
    expect(listeners(grant.signal)).toBe(0);
  });

  it("aborts an in-flight callback at once when the supervisor's lifetime ends", async () => {
    const b = waitingBroker();
    const life = new AbortController();
    const lanes = supervisor(undefined, undefined, undefined, b.broker, undefined, {
      signal: life.signal,
    });
    await lanes.register();
    const call = lanes.invoke("run", ["wait"], org("a"));
    const settled = call.catch((error: unknown) => error);
    await b.entered.promise;
    life.abort(new Error("retired"));
    expect(b.signal()?.aborted).toBe(true);
    expect(await settled).toBeInstanceOf(Error);
  });
});

it("keeps a sibling callback and serving lane alive when a cancelled callback settles", async () => {
  const lanes = supervisor();
  await lanes.register();
  const started = gate();
  handleInvocation = async (_method, payload, signal) => {
    const [arg] = (payload as Request).args;
    if (arg === "cancel") {
      const aborted = gate();
      signal.addEventListener("abort", () => aborted.resolve(), { once: true });
      started.resolve();
      await aborted.promise;
    }
    return arg;
  };
  const controller = new AbortController();
  const cancelled = lanes.invoke("run", ["cancel"], org("a", "api", controller.signal));
  const result = expect(cancelled).rejects.toMatchObject({ code: "cancelled" });
  await started.promise;
  const sibling = lanes.invoke("run", ["sibling"], org("a"));
  controller.abort();
  await expect(sibling).resolves.toBe("sibling");
  await result;
  await expect(lanes.invoke("run", ["later"], org("a"))).resolves.toBe("later");
  expect(created.filter((lane) => lane.org === "a")).toHaveLength(1);
});

it("opens a cold lane after another organization's cancellation grace expires", async () => {
  vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
  const onCrash = vi.fn();
  const lanes = supervisor(new IsolatedExtensionQuota(), "revision-a", onCrash);
  await lanes.register();
  const started = gate();
  const release = gate();
  handleInvocation = async (_method, payload) => {
    const [name] = (payload as Request).args;
    if (name === "hung") {
      started.resolve();
      await release.promise;
    }
    return name;
  };
  const stop = new AbortController();
  const hung = lanes.invoke("run", ["hung"], org("a", "api", stop.signal));
  const cancelled = expect(hung).rejects.toMatchObject({ code: "cancelled" });
  await started.promise;
  try {
    stop.abort();
    await vi.advanceTimersByTimeAsync(250);
    await cancelled;
    await expect(lanes.invoke("run", ["cold"], org("b"))).resolves.toBe("cold");
    expect(onCrash).not.toHaveBeenCalled();
  } finally {
    release.resolve();
  }
});

it("wakes a pending deployment prewarm when crash backoff expires without another request", async () => {
  vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
  const quota = new IsolatedExtensionQuota();
  const lanes = supervisor(quota);
  await lanes.register();
  const backoff = quota.crashed("revision-a");
  const targets = [{ mode: "deployment", orgId: undefined, count: 1 }] as const;
  const warming = lanes.prewarm(targets, new AbortController().signal, "cutover");
  await vi.advanceTimersByTimeAsync(backoff - 1);
  expect(lanes.warmStatus(targets)).toBe(0);
  await vi.advanceTimersByTimeAsync(2);
  expect(lanes.warmStatus(targets)).toBe(1);
  await expect(warming).resolves.toBe(true);
});

it("frees a principal's callback permits and waits once when its lane exits (#1519)", async () => {
  const quota = new IsolatedExtensionQuota(() => ({
    ...STANDARD_CAPACITY,
    callbacksPerPrincipal: 16,
  }));
  const principal = "a\u0000service";
  // Each callback runs until its lane ends.
  const broker: BrokerCall = (_method, _args, _invocation, signal) =>
    new Promise((_, reject) => {
      signal?.addEventListener("abort", () => reject(new IsolatedRpcError("cancelled")), {
        once: true,
      });
    });
  const lanes = supervisor(quota, "revision-a", vi.fn(), broker);
  await lanes.register();
  handleInvocation = async (_method, payload) => {
    const { invocation } = payload as Request;
    const lane = created.at(-1);
    if (!lane) throw new Error("Expected a serving lane");
    // 16 permits held (alone, it borrows up to 32 - 16), then one waits.
    await Promise.allSettled(
      Array.from({ length: 17 }, () => lane.peer.call("broker.scope", { invocation, args: [] })),
    );
    return null;
  };
  const call = lanes.invoke("run", [], org("a")).catch((error: unknown) => error);
  await vi.waitFor(() => {
    expect(quota.callbackPermits(principal)).toBe(16);
    expect(quota.waitingCallbacks).toBe(1);
  });
  // The child dies: the lane's real teardown ends every callback and wait of the lane.
  created.at(-1)?.peer.close(new IsolatedRpcError("failed"));
  await call;
  await vi.waitFor(() => {
    expect(quota.callbackPermits(principal)).toBe(0);
    expect(quota.waitingCallbacks).toBe(0);
  });
  // A new lane (another revision: the crashed one backs off) gets the full allowance back.
  const next = supervisor(quota, "revision-b", vi.fn(), broker);
  await next.register();
  const again = next.invoke("run", [], org("a")).catch((error: unknown) => error);
  await vi.waitFor(() => {
    expect(quota.callbackPermits(principal)).toBe(16);
    expect(quota.waitingCallbacks).toBe(1);
  });
  await next.close();
  await again;
  expect(quota.callbackPermits(principal)).toBe(0);
});

it("backs off a crashed revision without blocking a different revision", async () => {
  vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
  const quota = new IsolatedExtensionQuota();
  const onCrash = vi.fn();
  const lanes = supervisor(quota, "revision-a", onCrash);
  await lanes.register();
  await lanes.invoke("run", ["a"], org("a"));
  created.at(-1)?.peer.close(new IsolatedRpcError("failed"));
  await vi.advanceTimersByTimeAsync(0);
  expect(onCrash).toHaveBeenCalledWith(1_000, "exited");
  await expect(lanes.invoke("run", ["a"], org("a"))).rejects.toMatchObject({ code: "overloaded" });
  const retry = supervisor(quota, "revision-a");
  await expect(retry.register()).rejects.toMatchObject({ code: "overloaded" });
  const other = supervisor(quota, "revision-b");
  await expect(other.register()).resolves.toEqual([]);
  await vi.advanceTimersByTimeAsync(1_000);
  await expect(retry.register()).resolves.toEqual([]);
});

it("pauses unconfirmed removals while no lane supervisor is live and resumes without freeing the slot early", async () => {
  vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
  const quota = new IsolatedExtensionQuota();
  const retryRemove = vi
    .fn(async () => {})
    .mockRejectedValueOnce(new Error("Engine still unavailable"));
  const previous = supervisor(quota);
  vi.mocked(startExtensionSandbox).mockRejectedValueOnce(
    new ExtensionSandboxUnconfirmedCleanupError(retryRemove),
  );
  await expect(previous.register()).rejects.toBeInstanceOf(ExtensionSandboxUnconfirmedCleanupError);
  await previous.close();
  await vi.advanceTimersByTimeAsync(1_000);
  expect(retryRemove).not.toHaveBeenCalled();
  expect(quota.atCapacity("registration")).toBe(true);

  const replacement = supervisor(quota, "revision-b");
  const registration = replacement.register();
  await vi.advanceTimersByTimeAsync(250);
  expect(retryRemove).toHaveBeenCalledTimes(1);
  expect(quota.atCapacity("registration")).toBe(true);

  await vi.advanceTimersByTimeAsync(500);
  expect(retryRemove).toHaveBeenCalledTimes(2);
  await expect(registration).resolves.toEqual([]);
});

it("bounds one org queue across roles and rotates admission across organizations", async () => {
  const lanes = supervisor(
    new IsolatedExtensionQuota(() => ({
      ...STANDARD_CAPACITY,
      servingLanes: 4,
      maxQueuedPerLane: 4,
    })),
  );
  await lanes.register();
  const ready = gate();
  const active = new Map(["a", "b", "c", "d"].map((name) => [name, gate()]));
  let serving = 0;
  handleInvocation = async (_method, payload) => {
    const [name] = (payload as Request).args as [string];
    const held = active.get(name);
    if (held) {
      if (++serving === 4) ready.resolve();
      await held.promise;
    }
    return name;
  };
  const running = [...active.keys()].map((name) => lanes.invoke("run", [name], org(name)));
  await ready.promise;
  const cancel = new AbortController();
  const cancelled = lanes.invoke("run", ["cancelled"], org("e", "gateway", cancel.signal));
  const rejection = expect(cancelled).rejects.toMatchObject({ code: "cancelled" });
  const queued = [
    lanes.invoke("run", ["e-api"], org("e")),
    lanes.invoke("run", ["e-worker"], org("e", "worker")),
    lanes.invoke("run", ["e-worker-2"], org("e", "worker")),
  ];
  const other = lanes.invoke("run", ["f"], org("f"));
  try {
    await expect(lanes.invoke("run", ["overflow"], org("e"))).rejects.toMatchObject({
      code: "overloaded",
    });
    cancel.abort();
    await rejection;
    active.get("a")?.resolve();
    active.get("b")?.resolve();
    await expect(other).resolves.toBe("f");
    const newcomers = created.filter((lane) => lane.org === "e" || lane.org === "f");
    expect(newcomers.slice(0, 2).map((lane) => lane.org)).toEqual(["e", "f"]);
    await expect(Promise.all(queued)).resolves.toEqual(["e-api", "e-worker", "e-worker-2"]);
  } finally {
    for (const held of active.values()) held.resolve();
    await Promise.allSettled([...running, ...queued, other]);
  }
});

it("caps unidentified serving work and refuses scheduling identity supplied by the child", async () => {
  const quota = new IsolatedExtensionQuota(() => ({
    ...STANDARD_CAPACITY,
    callsPerLane: 16,
    maxQueuedPerLane: 32,
  }));
  const lanes = supervisor(quota);
  await lanes.register();
  const full = gate();
  const release = gate();
  let entered = 0;
  let verified = 0;
  const forged = { principal: "victim", conversation: "other", connection: "inbound" };
  handleInvocation = async (_method, payload) => {
    const { invocation, args } = payload as Request;
    if (args[0] === "member") return args[0];
    const lane = created.find((candidate) => candidate.org === "a");
    if (!lane) throw new Error("Expected serving lane");
    entered++;
    await expect(
      lane.peer.call("broker.scope", { invocation, args: [], ...forged }),
    ).rejects.toMatchObject({ code: "refused" });
    if (++verified === 8) full.resolve();
    await release.promise;
    return "service";
  };
  const active = Array.from({ length: 8 }, () => lanes.invoke("run", [forged], org("a")));
  await full.promise;
  try {
    const pending = lanes.invoke("run", [forged], org("a"));
    active.push(pending);
    await expect(
      lanes.invoke("run", ["member"], {
        ...org("a"),
        admission: { accountId: "real-member", conversationId: "real-thread" },
      }),
    ).resolves.toBe("member");
    expect(entered).toBe(8);
  } finally {
    release.resolve();
    await Promise.allSettled(active);
  }
});

it.each(["revoke", "shutdown"] as const)(
  "cleans up a principal's queued calls on %s across overlapping revisions",
  async (action) => {
    vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
    const quota = new IsolatedExtensionQuota(() => ({
      ...STANDARD_CAPACITY,
      maxUnaryPerPrincipal: 1,
    }));
    const old = supervisor(quota, "old");
    const current = supervisor(quota, "current");
    await old.register();
    await current.register();
    const entered = gate();
    const release = gate();
    let executions = 0;
    handleInvocation = async () => {
      if (++executions === 1) {
        entered.resolve();
        await release.promise;
      }
      return "ran";
    };
    const scope = { ...org("a"), admission: { accountId: "same" } };
    const first = old.invoke("run", [], scope);
    await entered.promise;
    const queued = current.invoke("run", [], scope);
    const rejected = expect(queued).rejects.toMatchObject({
      code: action === "revoke" ? "refused" : "closed",
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(executions).toBe(1);
    expect(quota.admission.size).toBe(1);
    if (action === "revoke") current.revokeOrg("a");
    else await current.close();
    await rejected;
    expect(quota.admission.size).toBe(0);
    release.resolve();
    await first;
    await expect(old.invoke("run", [], scope)).resolves.toBe("ran");
    await old.close();
    await current.close();
    expect(vi.getTimerCount()).toBe(0);
  },
);

it("admits eight simultaneous calls to a warm lane without consuming its queue", async () => {
  const lanes = supervisor();
  await lanes.register();
  await lanes.invoke("run", ["warm"], org("a"));
  const args = Array.from({ length: 8 }, (_, index) => index);
  const wave = args.map((index) => lanes.invoke("run", [index], org("a")));
  await expect(Promise.all(wave)).resolves.toEqual(args);
});

it.each([
  ["refuses another serving callback", "org"],
  ["admits a setup check callback", "setupCheck"],
] as const)("%s while serving callbacks fill the shared ceiling", async (_title, mode) => {
  const entered = gate();
  const release = gate();
  let active = 0;
  const lanes = supervisor(
    new IsolatedExtensionQuota(() => ({ ...STANDARD_CAPACITY, servingLanes: 5 })),
    undefined,
    undefined,
    async (_method, _args, scope) => {
      if (scope.mode === "setupCheck") return "checked";
      if (++active > 32) return "unexpected callback";
      if (active === 32) entered.resolve();
      await release.promise;
      return scope.orgId;
    },
  );
  await lanes.register();
  const orgIds = ["a", "b", "c", "d"];
  for (const orgId of orgIds) await lanes.invoke("run", ["warm"], org(orgId));
  handleInvocation = (_method, payload) => {
    const { invocation, args } = payload as Request;
    const lane = created.find((candidate) => candidate.org === args[0]);
    if (!lane) throw new Error("Expected a serving lane");
    return lane.peer.call("broker.scope", { invocation, args: [] });
  };
  const requested = orgIds.flatMap((orgId) => Array.from({ length: 8 }, () => orgId));
  const wave = Promise.all(requested.map((orgId) => lanes.invoke("run", [orgId], org(orgId))));
  try {
    await Promise.race([entered.promise, wave]);
    expect(active).toBe(32);
    if (mode === "setupCheck") {
      await expect(
        lanes.invoke("setup.check:probe", ["setup"], { mode, orgId: "setup" }),
      ).resolves.toBe("checked");
    } else {
      await expect(lanes.invoke("run", ["e"], org("e"))).rejects.toMatchObject({
        code: "overloaded",
      });
    }
  } finally {
    release.resolve();
  }
  await expect(wave).resolves.toEqual(requested);
});

it("runs up to two ephemeral setup checks and refuses one queued for ten seconds", async () => {
  vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
  const lanes = supervisor(
    new IsolatedExtensionQuota(() => ({ ...STANDARD_CAPACITY, controlStartsPerSecond: 8 })),
  );
  await lanes.register();
  const started = gate();
  const release = gate();
  let active = 0;
  handleInvocation = async (_method, payload) => {
    if (++active === 2) started.resolve();
    await release.promise;
    return (payload as Request).args[0];
  };
  const running = ["a", "b"].map((orgId) =>
    lanes.invoke("check", [orgId], { orgId, mode: "setupCheck" }),
  );
  await started.promise;
  const queued = lanes.invoke("check", ["c"], { orgId: "c", mode: "setupCheck" });
  const refusal = expect(queued).rejects.toMatchObject({ code: "overloaded", reason: "deadline" });
  try {
    await vi.advanceTimersByTimeAsync(9_999);
    expect(created.filter((lane) => lane.scope === "setupCheck")).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    await refusal;
    expect(created.filter((lane) => lane.scope === "setupCheck")).toHaveLength(2);
  } finally {
    release.resolve();
    await Promise.allSettled([...running, queued]);
  }
  expect(created.every((lane) => !live.has(lane.peer))).toBe(true);
});

it("returns the control process allowance after a failed removal recovers", async () => {
  vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
  const start = vi.mocked(startExtensionSandbox).getMockImplementation();
  if (!start) throw new Error("Expected a sandbox fixture");
  const remove = vi.fn<() => Promise<void>>();
  remove
    .mockRejectedValueOnce(new Error("Engine unavailable"))
    .mockRejectedValueOnce(new Error("Engine unavailable"))
    .mockRejectedValueOnce(new Error("Engine unavailable"))
    .mockResolvedValue(undefined);
  vi.mocked(startExtensionSandbox).mockImplementationOnce(async (options) => {
    const sandbox = await start(options);
    return {
      ...sandbox,
      close: async () => {
        await sandbox.close();
        await remove();
      },
    };
  });
  const lanes = supervisor();
  await lanes.register();
  const setup = lanes.invoke("check", ["ready"], { orgId: "a", mode: "setupCheck" });
  const completed = expect(setup).resolves.toBe("ready");
  void completed.catch(() => {});
  await vi.advanceTimersByTimeAsync(2_001);
  await completed;
  expect(remove).toHaveBeenCalledTimes(4);
});

it("does not double the callback burst when two revisions serve simultaneously", async () => {
  vi.useFakeTimers({ toFake: ["performance"] });
  const quota = new IsolatedExtensionQuota(() => ({
    ...STANDARD_CAPACITY,
    ingressBytesPerSecond: 1024 * 1024,
  }));
  const previous = supervisor(quota, "revision-a");
  const next = supervisor(quota, "revision-b");
  await previous.register();
  await next.register();
  await previous.invoke("run", ["warm"], org("a"));
  await next.invoke("run", ["warm"], org("b"));
  const burst = gate();
  let arrived = 0;
  handleInvocation = async (_method, payload) => {
    const { invocation, args } = payload as Request;
    const lane = created.find((entry) => entry.org === args[0]);
    if (!lane) throw new Error("Expected a serving lane");
    if (++arrived === 2) burst.resolve();
    await burst.promise;
    const upload = new RpcByteChunk({ invocation, args: [] }, new Uint8Array(220 * 1024));
    const outcomes: string[] = [];
    for (let attempt = 0; attempt < (args[1] === "burst" ? 2 : 1); attempt++) {
      try {
        await lane.peer.call("broker.storage.write", upload);
        outcomes.push("accepted");
      } catch (error) {
        if (!(error instanceof IsolatedRpcError)) throw error;
        outcomes.push(error.code);
      }
    }
    return outcomes;
  };
  const results = await Promise.all([
    previous.invoke("run", ["a", "burst"], org("a")),
    next.invoke("run", ["b", "burst"], org("b")),
  ]);
  expect(results.flat().sort()).toEqual(["accepted", "accepted", "overloaded", "overloaded"]);
  vi.advanceTimersByTime(500);
  await expect(next.invoke("run", ["b"], org("b"))).resolves.toEqual(["accepted"]);
});

it.each([
  ["dialIn", "setup_dial_in_unavailable"],
  ["devices", "setup_devices_unavailable"],
] as const)("treats a child-claimed ctx.%s setup code as diagnostic only", async (group, code) => {
  const lines: string[] = [];
  const logger = createLogger("warn", { write: (line) => lines.push(line) });
  const onStartFailure = vi.fn<NonNullable<IsolatedLaneOptions["onStartFailure"]>>((report) => {
    logger.warn("Isolated extension lane failed to start", { ...report });
  });
  const onCrash = vi.fn();
  const lanes = supervisor(undefined, "revision-a", onCrash, undefined, undefined, {
    onStartFailure,
  });
  beforeInitialize = async () => {
    const claimed = new IsolatedRpcError(code);
    claimed.message = "fixture-setup-secret";
    throw claimed;
  };
  const reason = `Isolated extension setup failed. ctx.${group} is unavailable in isolation. Do not read it during setup. Read it only when needed inside in-process provider methods.`;
  await expect(lanes.register()).rejects.toMatchObject({ code, message: reason });
  expect(onStartFailure).toHaveBeenCalledExactlyOnceWith({
    mode: "registration",
    failure: "error",
    category: "setup_failed",
    reason,
  });
  expect(lines.join("")).toContain(reason);
  expect(lines.join("")).not.toContain("fixture-setup-secret");
  expect(onCrash).toHaveBeenCalledExactlyOnceWith(1_000, "start_failed");
});

it("does not log worker text even if it claims to be a PID 1 observation", async () => {
  const lines: string[] = [];
  const logger = createLogger("warn", { write: (line) => lines.push(line) });
  const onStartFailure = vi.fn<NonNullable<IsolatedLaneOptions["onStartFailure"]>>((report) => {
    logger.warn("Isolated extension lane failed to start", { ...report });
  });
  const lanes = supervisor(undefined, "revision-a", undefined, undefined, undefined, {
    onStartFailure,
  });
  beforeInitialize = async (_orgId, stderr) => {
    stderr.write(
      "The extension sandbox failed its mandatory Linux isolation check: " +
        "read_only_mounts (fixture-startup-secret).\n",
    );
    throw new IsolatedRpcError("setup_failed");
  };
  await expect(lanes.register()).rejects.toMatchObject({ code: "setup_failed" });
  expect(onStartFailure).toHaveBeenCalledExactlyOnceWith({
    mode: "registration",
    failure: "error",
    category: "setup_failed",
  });
  expect(lines.join("")).toContain('"category":"setup_failed"');
  expect(lines.join("")).not.toContain("fixture-startup-secret");
});

it("reports only allowlisted PID 1 observations from sandbox stderr", async () => {
  const onStartFailure = vi.fn();
  const lanes = supervisor(undefined, "revision-a", undefined, undefined, undefined, {
    onStartFailure,
  });
  beforeInitialize = async (_orgId, stderr) => {
    stderr.write("The extension sandbox failed its mandatory Linux isolation check: ");
    stderr.write("read_only_mounts (malformed mountinfo).\n");
    throw new IsolatedRpcError("closed");
  };
  await expect(lanes.register()).rejects.toMatchObject({ code: "closed" });
  expect(onStartFailure).toHaveBeenCalledExactlyOnceWith({
    mode: "registration",
    failure: "exited",
    isolationCheck: { name: "read_only_mounts", observed: "malformed mountinfo" },
  });
});

it("names the organization of an org lane that failed to start", async () => {
  const onStartFailure = vi.fn();
  const lanes = supervisor(undefined, "revision-a", undefined, undefined, undefined, {
    onStartFailure,
  });
  await lanes.register();
  beforeInitialize = async (orgId) => {
    if (orgId !== undefined) throw new Error("setup failed");
  };
  // the caller is released before the lane finished closing; the report follows the close
  const reported = new Promise((resolve) => onStartFailure.mockImplementation(resolve));
  await expect(lanes.invoke("run", [], org("org-a"))).rejects.toBeDefined();
  await expect(reported).resolves.toMatchObject({
    mode: "org",
    orgId: "org-a",
    failure: "error",
  });
});

it("lets one warning per key through each window and counts the suppressed ones", () => {
  let now = 0;
  const window = warningWindow(60_000, () => now);
  const warned: [string, number][] = [];
  const warn = (key: string) => window(key, (suppressed) => warned.push([key, suppressed]));
  warn("collab");
  warn("collab");
  warn("todo");
  warn("collab");
  now = 60_000;
  warn("collab");
  expect(warned).toEqual([
    ["collab", 0],
    ["todo", 0],
    ["collab", 2],
  ]);
});

it("backs off registration failures across attempts of the same revision", async () => {
  vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
  const quota = new IsolatedExtensionQuota();
  const onCrash = vi.fn();
  const first = supervisor(quota, "revision-a", onCrash);
  vi.mocked(startExtensionSandbox).mockRejectedValueOnce(new Error("sandbox unavailable"));
  await expect(first.register()).rejects.toThrow("sandbox unavailable");
  expect(onCrash).toHaveBeenLastCalledWith(1_000, "start_failed");
  await expect(supervisor(quota, "revision-a").register()).rejects.toMatchObject({
    code: "overloaded",
  });
  await vi.advanceTimersByTimeAsync(1_000);
  const retry = supervisor(quota, "revision-a", onCrash);
  vi.mocked(startExtensionSandbox).mockRejectedValueOnce(new Error("sandbox unavailable"));
  await expect(retry.register()).rejects.toThrow("sandbox unavailable");
  expect(onCrash).toHaveBeenLastCalledWith(2_000, "start_failed");
});

it("keeps a busy lane accepting calls while a different org waits for a process", async () => {
  vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
  const lanes = supervisor(
    new IsolatedExtensionQuota(() => ({ ...STANDARD_CAPACITY, servingLanes: 4 })),
  );
  await lanes.register();
  const oldestReady = gate();
  const ready = gate();
  const held = new Map(["a-first", "a-second", "b", "c", "d"].map((name) => [name, gate()]));
  const started: string[] = [];
  handleInvocation = async (_method, payload) => {
    const [name] = (payload as Request).args as [string];
    started.push(name);
    if (started.length === 2) oldestReady.resolve();
    if (started.length === held.size) ready.resolve();
    await held.get(name)?.promise;
    return name;
  };
  const active = ["a-first", "a-second"].map((name) => lanes.invoke("run", [name], org("a")));
  await oldestReady.promise;
  active.push(...["b", "c", "d"].map((name) => lanes.invoke("run", [name], org(name))));
  await ready.promise;

  const stop = new AbortController();
  const cold = lanes.invoke("run", ["e"], org("e", "api", stop.signal));
  void cold.catch(() => {});
  let renewal: Promise<unknown> | undefined;
  try {
    await vi.advanceTimersByTimeAsync(0);
    held.get("a-first")?.resolve();
    await active[0];
    renewal = lanes.invoke("run", ["a-renewed"], org("a", "api", stop.signal));
    void renewal.catch(() => {});
    const other = lanes.invoke("run", ["b-renewed"], org("b", "api", stop.signal));
    void other.catch(() => {});
    await vi.advanceTimersByTimeAsync(0);
    expect(started).toContain("b-renewed");
    expect(started).toContain("a-renewed");
    expect(started).not.toContain("e");

    held.get("a-second")?.resolve();
    await active[1];
    await vi.advanceTimersByTimeAsync(250);
    await expect(cold).resolves.toBe("e");
  } finally {
    stop.abort();
    for (const pending of held.values()) pending.resolve();
    await Promise.allSettled([...active, cold, renewal]);
  }
});

it("rechecks a queued cold organization when an abandoned startup becomes idle", async () => {
  vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
  const lanes = supervisor(
    new IsolatedExtensionQuota(() => ({ ...STANDARD_CAPACITY, servingLanes: 4 })),
  );
  await lanes.register();
  const opening = gate();
  const initialized = gate();
  beforeInitialize = (orgId) => {
    if (orgId !== "a") return;
    opening.resolve();
    return initialized.promise;
  };
  const ready = gate();
  const release = gate();
  let serving = 0;
  handleInvocation = async (_method, payload) => {
    const [name] = (payload as Request).args;
    if (name !== "e") {
      if (++serving === 3) ready.resolve();
      await release.promise;
    }
    return name;
  };

  const stopOpening = new AbortController();
  const abandoned = lanes.invoke("run", ["a"], org("a", "api", stopOpening.signal));
  void abandoned.catch(() => {});
  const active = ["b", "c", "d"].map((name) => lanes.invoke("run", [name], org(name)));
  await Promise.all([opening.promise, ready.promise]);
  const stopCold = new AbortController();
  const cold = lanes.invoke("run", ["e"], org("e", "api", stopCold.signal));
  void cold.catch(() => {});
  try {
    stopOpening.abort();
    await expect(abandoned).rejects.toMatchObject({ code: "cancelled" });
    await vi.advanceTimersByTimeAsync(0);
    expect(created.some((lane) => lane.org === "e")).toBe(false);

    initialized.resolve();
    await vi.advanceTimersByTimeAsync(250);
    expect(created.some((lane) => lane.org === "e")).toBe(true);
    await expect(cold).resolves.toBe("e");
  } finally {
    stopCold.abort();
    initialized.resolve();
    release.resolve();
    await Promise.allSettled([...active, abandoned, cold]);
  }
});

it("closes an idle organization's database socket on revocation and leaves other lanes available", async () => {
  const lanes = supervisor();
  await lanes.register();
  await lanes.invoke("run", ["a"], org("a"));
  await lanes.invoke("run", ["b"], org("b"));
  const [revoked, unaffected] = dbLanes;

  lanes.revokeOrg("a");

  expect(revoked?.closed).toBe(true);
  expect(unaffected?.closed).toBe(false);
  await expect(lanes.invoke("run", ["still running"], org("b"))).resolves.toBe("still running");
  expect(created.find((lane) => lane.org === "a")?.peer.closed).toBe(true);
  expect(created.filter((lane) => lane.org === "b")).toHaveLength(1);
});

it("closes a database socket while its serving lane is initializing", async () => {
  const lanes = supervisor();
  await lanes.register();
  const opening = gate();
  const initialize = gate();
  beforeInitialize = (orgId) => {
    if (orgId !== "a") return;
    opening.resolve();
    return initialize.promise;
  };
  const invocation = lanes.invoke("run", ["a"], org("a"));
  void invocation.catch(() => {});
  await opening.promise;

  try {
    lanes.revokeOrg();
    expect(dbLanes[0]?.closed).toBe(true);
    await expect(invocation).rejects.toMatchObject({ code: "refused" });
    expect(created.find((lane) => lane.org === "a")?.peer.closed).toBe(true);
  } finally {
    initialize.resolve();
  }
});

it("wakes fair admission when preflight releases a saturated serving quota", () => {
  const quota = new IsolatedExtensionQuota(() => ({
    ...STANDARD_CAPACITY,
    servingLanes: 1,
    callsPerLane: 2,
  }));
  const wake = vi.fn();
  const unwatch = quota.watch(wake);
  const removeFair = quota.admission.add({
    org: "b",
    principal: "service",
    conversation: undefined,
    work: "unary",
    policy: undefined,
    admit: () => false,
  });

  preflight(quota, "a", "p0")();
  expect(wake).not.toHaveBeenCalled();
  const first = preflight(quota, "a", "p1");
  const second = preflight(quota, "a", "p2");
  first();
  second();
  expect(wake).toHaveBeenCalledTimes(1);

  removeFair();
  unwatch();
});

it("shares a bounded preflight budget across organizations and releases reservations once", async () => {
  vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
  const quota = new IsolatedExtensionQuota(() => ({
    ...STANDARD_CAPACITY,
    servingLanes: 4,
    callsPerLane: 8,
  }));
  const lanes = supervisor(quota);
  await lanes.register();
  const held = Array.from({ length: 8 }, (_, index) => preflight(quota, "a", `p${index}`));
  try {
    expect(() => preflight(quota, "a", "p8")).toThrow(
      expect.objectContaining({ code: "overloaded" }),
    );
    for (const name of ["b", "c", "d"]) {
      held.push(...Array.from({ length: 8 }, (_, index) => preflight(quota, name, `p${index}`)));
    }
    expect(() => preflight(quota, "e", "p0")).toThrow(
      expect.objectContaining({ code: "overloaded" }),
    );
    const callerDeadline = lanes.invoke("run", ["full"], {
      ...org("e"),
      deadline: performance.now() + 20,
    });
    const callerError = callerDeadline.catch((error: unknown) => error);
    const queueDeadline = expect(lanes.invoke("run", ["full"], org("e"))).rejects.toMatchObject({
      code: "overloaded",
      reason: "deadline",
      retryAfterMs: expect.any(Number),
    });
    await vi.advanceTimersByTimeAsync(20);
    expect(await callerError).toMatchObject({ code: "deadline" });
    expect(await callerError).not.toHaveProperty("retryAfterMs");
    await vi.advanceTimersByTimeAsync(STANDARD_CAPACITY.maxQueueWaitMs - 20);
    await queueDeadline;

    held[0]?.();
    held[0]?.();
    const replacement = preflight(quota, "a", "p0");
    held.push(replacement);
    expect(() => preflight(quota, "e", "p0")).toThrow(
      expect.objectContaining({ code: "overloaded" }),
    );
  } finally {
    for (const release of held) release();
  }
  await expect(lanes.invoke("run", ["available"], org("e"))).resolves.toBe("available");
});

it("bounds config preparation and invocation by the remaining call budget", async () => {
  vi.useFakeTimers({ toFake: ["performance"] });
  const rpc = vi.spyOn(IsolatedRpcPeer.prototype, "call");
  const lanes = supervisor();
  await lanes.register();
  beforeInitialize = (orgId) => {
    if (orgId !== undefined) vi.advanceTimersByTime(8_000);
    return undefined;
  };
  handleConfig = () => {
    vi.advanceTimersByTime(3_000);
    return null;
  };
  const scope = { ...org("budget"), deadline: performance.now() + 18_000 };
  await expect(lanes.invoke("run", ["ok"], scope)).resolves.toBe("ok");
  const timeout = (method: string) =>
    rpc.mock.calls.find(([name]) => name === method)?.[2]?.timeoutMs;
  expect(timeout("config.prepare")).toBe(10_000);
  expect(timeout("invoke")).toBe(7_000);
});

it("does not dispatch an invoke when the caller cancels during config preparation", async () => {
  const lanes = supervisor();
  await lanes.register();
  const entered = gate();
  const release = gate();
  handleConfig = async () => {
    entered.resolve();
    await release.promise;
    return null;
  };
  const invoke = vi.fn(handleInvocation);
  handleInvocation = invoke;
  const controller = new AbortController();
  const scope = org("cancel");
  const call = lanes.invoke("run", ["aborted"], { ...scope, signal: controller.signal });
  const captured = call.catch((error: unknown) => error);
  await Promise.race([
    entered.promise,
    captured.then(() => {
      throw new Error("Config was not prepared");
    }),
  ]);
  try {
    controller.abort(new IsolatedRpcError("cancelled"));
    expect(await captured).toMatchObject({ code: "cancelled" });
    expect(invoke).not.toHaveBeenCalled();
  } finally {
    release.resolve();
  }
  await expect(lanes.invoke("run", ["next"], scope)).resolves.toBe("next");
  expect(invoke).toHaveBeenCalledTimes(1);
});

it("raises a live serving lane's receive budget before sending more calls", async () => {
  let capacity = STANDARD_CAPACITY;
  const quota = new IsolatedExtensionQuota(() => capacity);
  const lanes = supervisor(quota);
  await lanes.register();
  const messages: [string, unknown][] = [];
  handleInvocation = (method, payload) => {
    messages.push([method, payload]);
    return true;
  };
  await lanes.invoke("test", [], org("org-a"));
  expect(created.find((lane) => lane.org === "org-a")?.init.receiveBudget).toMatchObject({
    framesPerSecond: 10_000,
  });

  capacity = { ...capacity, ingressFramesPerSecond: 12_000 };
  await Promise.all([
    lanes.invoke("test", [], org("org-a")),
    lanes.invoke("test", [], org("org-a")),
  ]);

  expect(created.filter((lane) => lane.org === "org-a")).toHaveLength(1);
  expect(messages.map(([method]) => method)).toEqual([
    "invoke",
    CHILD_INGRESS_UPDATE,
    "invoke",
    "invoke",
  ]);
  expect(messages[1]?.[1]).toMatchObject({ framesPerSecond: 24_000 });
});

describe("capacity limits and metrics (task 1.2c)", () => {
  class InMemoryReader extends MetricReader {
    protected async onShutdown(): Promise<void> {}
    protected async onForceFlush(): Promise<void> {}
  }
  const reader = new InMemoryReader();
  const provider = new MeterProvider({ readers: [reader] });

  beforeAll(() => {
    expect(metrics.setGlobalMeterProvider(provider)).toBe(true);
  });
  afterAll(async () => {
    metrics.disable();
    await provider.shutdown();
  });

  type Point = { attributes: Record<string, unknown>; value: unknown };
  async function points(name: string): Promise<Point[]> {
    const { resourceMetrics } = await reader.collect();
    return resourceMetrics.scopeMetrics
      .flatMap((scope) => scope.metrics)
      .filter((metric) => metric.descriptor.name === name)
      .flatMap((metric) => metric.dataPoints as Point[]);
  }
  /** Sum of a counter or gauge, or the count of a histogram, over the matching points. */
  async function total(name: string, match: Record<string, unknown> = {}): Promise<number> {
    let sum = 0;
    for (const point of await points(name)) {
      if (!Object.entries(match).every(([key, value]) => point.attributes[key] === value)) continue;
      const value = point.value as number | { count: number };
      sum += typeof value === "number" ? value : value.count;
    }
    return sum;
  }

  function observed(plugin: string) {
    const usage = new ExtensionUsageCounters();
    const observer = new IsolationObserver(
      plugin,
      "a".repeat(64),
      (orgId) => (orgId === undefined ? "none" : orgId === "big" ? "big" : "other"),
      usage,
    );
    return { usage, observer };
  }

  const checkoutDeadlineMs = 50;

  /**
   * A test-written child that does the same work traced or not (one broker callback), attaches
   * two checkout waits to its terminal frame (one failed when the call fails) and then answers,
   * fails as an exhausted pool, or waits for its deadline. It never makes a metric callback, so
   * these tests check the kernel side only (it adds no callback and takes the waits from every
   * terminal frame); the real child's callbacks are checked in isolated-child-db-lease.test.ts.
   */
  function waitingChild(frames: ChildInvoke[], outcome: "answer" | "exhausted" | "deadline") {
    handleInvocation = async (_method, payload, signal, terminal) => {
      const frame = childInvokeSchema.parse(payload);
      frames.push(frame);
      const lane = created.at(-1);
      if (!lane) throw new Error("Expected a serving lane");
      await lane.peer.call("broker.scope", { invocation: frame.invocation, args: [] });
      if (frame.pgAcquire) {
        terminal.pgAcquire = outcome === "answer" ? [0.004, 0.035] : [0.004];
        if (outcome !== "answer") terminal.pgAcquireFailed = [0.035];
      }
      if (outcome === "exhausted") throw new IsolatedRpcError("overloaded");
      if (outcome === "deadline") {
        // Expire the RPC after the broker callback and samples, even on a slow lane start.
        const aborted = new Promise((resolve) =>
          signal.addEventListener("abort", resolve, { once: true }),
        );
        vi.advanceTimersByTime(checkoutDeadlineMs);
        await aborted;
        throw new Error("aborted");
      }
      return frame.diagnostics
        ? { value: "ok", childPause: { loopMaxMs: 1, gcMs: 0, gcCount: 0 } }
        : "ok";
    };
  }

  it.each([
    ["answers", "answer", { resolves: "ok" }],
    ["fails on an exhausted pool", "exhausted", { code: "overloaded" }],
    ["runs out of time", "deadline", { code: "deadline" }],
  ] as const)(
    "records the checkout waits of a call that %s, and the kernel adds no callback (#1519)",
    async (_title, outcome, expected) => {
      declaresTables = true;
      if (outcome === "deadline") {
        vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
      }
      const plugin = `metrics-pg-${outcome}`;
      const { observer } = observed(plugin);
      const lanes = supervisor(undefined, `revision-pg-${outcome}`, vi.fn(), undefined, observer);
      await lanes.register();
      const frames: ChildInvoke[] = [];
      waitingChild(frames, outcome);
      const callbacks: IsolatedCallbackDiagnostic[] = [];
      const waits: IsolatedPgAcquireDiagnostic[] = [];
      const sinks = [
        [ISOLATED_CALLBACK_DIAGNOSTICS, (e: unknown) => callbacks.push(e as never)],
        [ISOLATED_PG_ACQUIRE_DIAGNOSTICS, (e: unknown) => waits.push(e as never)],
        [ISOLATED_CHILD_PAUSE_DIAGNOSTICS, () => {}],
      ] as const;
      const run = (traced: boolean) => {
        const scope = {
          ...org("big"),
          ...(traced && { diagnosticCallId: "call-pg" }),
          ...(outcome === "deadline" && { deadline: performance.now() + checkoutDeadlineMs }),
        };
        const call = lanes.invoke("run", [], scope);
        return "resolves" in expected
          ? expect(call).resolves.toBe(expected.resolves)
          : expect(call).rejects.toMatchObject(expected);
      };
      await run(false);
      for (const [name, sink] of sinks) channel(name).subscribe(sink);
      try {
        await run(true);
      } finally {
        for (const [name, sink] of sinks) channel(name).unsubscribe(sink);
      }
      expect(frames.map((frame) => [frame.pgAcquire, frame.diagnostics])).toEqual([
        [true, undefined],
        [true, true],
      ]);
      // kernel side only: the traced call's only callback is its child's own work
      expect(callbacks.map((event) => [event.callId, event.method])).toEqual([
        ["call-pg", "broker.scope"],
      ]);
      expect(waits).toEqual([
        outcome === "answer"
          ? expect.objectContaining({ callId: "call-pg", samples: [0.004, 0.035] })
          : expect.objectContaining({ callId: "call-pg", samples: [0.004], failed: [0.035] }),
      ]);
      // the production histogram records both calls' waits, by outcome
      const name = "capybara.isolation.pg_acquire_seconds";
      expect(await total(name, { plugin })).toBe(4);
      expect(await total(name, { plugin, outcome: "ok" })).toBe(outcome === "answer" ? 4 : 2);
      expect(await total(name, { plugin, outcome: "failed" })).toBe(outcome === "answer" ? 0 : 2);
    },
  );

  it("counts the waits of an answer near the frame limit as dropped, and the call succeeds (#1519)", async () => {
    declaresTables = true;
    const plugin = "metrics-pg-near-cap";
    const { observer } = observed(plugin);
    const lanes = supervisor(undefined, "revision-pg-near-cap", vi.fn(), undefined, observer);
    await lanes.register();
    const waits = Array.from({ length: 64 }, (_, i) => 0.001 * (i + 1));
    // the plain answer fits the 256 KiB frame with a few bytes to spare; with its waits it would not
    const value = "x".repeat(256 * 1024 - 120);
    handleInvocation = async (_method, payload, _signal, terminal) => {
      if (childInvokeSchema.parse(payload).pgAcquire) terminal.pgAcquire = waits;
      return value;
    };
    await expect(lanes.invoke("run", [], org("big"))).resolves.toBe(value);
    expect(await total("capybara.isolation.pg_acquire_samples_dropped", { plugin })).toBe(64);
    expect(await total("capybara.isolation.pg_acquire_seconds", { plugin })).toBe(0);
    // a dropped count beyond the reservoir rides beside the waits of an answer that fits
    handleInvocation = async (_method, _payload, _signal, terminal) => {
      terminal.pgAcquire = [0.002];
      terminal.pgAcquireDropped = 5;
      return "ok";
    };
    await expect(lanes.invoke("run", [], org("big"))).resolves.toBe("ok");
    expect(await total("capybara.isolation.pg_acquire_samples_dropped", { plugin })).toBe(69);
    expect(await total("capybara.isolation.pg_acquire_seconds", { plugin })).toBe(1);
  });

  it.each([
    ["a fraction", 1.5, true],
    ["a negative count", -1, true],
    ["a count above the cap", PG_ACQUIRE_DROPPED_MAX + 1, true],
    ["a count the call did not ask for", 1, false],
  ] as const)(
    "closes the lane on %s of dropped waits, leaving the counter unchanged (#1519)",
    async (_title, dropped, tables) => {
      declaresTables = tables;
      const plugin = `metrics-pg-dropped-${String(dropped)}-${tables}`;
      const { observer } = observed(plugin);
      const lanes = supervisor(undefined, `revision-${plugin}`, vi.fn(), undefined, observer);
      await lanes.register();
      const frames: ChildInvoke[] = [];
      handleInvocation = async (_method, payload, _signal, terminal) => {
        frames.push(childInvokeSchema.parse(payload));
        terminal.pgAcquireDropped = dropped;
        return "ok";
      };
      await expect(lanes.invoke("run", [], org("big"))).rejects.toBeInstanceOf(IsolatedRpcError);
      expect(frames.map((frame) => frame.pgAcquire)).toEqual([tables ? true : undefined]);
      const lane = created.at(-1);
      await expect.poll(() => lane?.peer.closed).toBe(true);
      expect(await total("capybara.isolation.pg_acquire_samples_dropped", { plugin })).toBe(0);
    },
  );

  it("sends only a config version on warm invokes and keeps config out of telemetry", async () => {
    const { usage, observer } = observed("metrics-config");
    const lanes = supervisor(undefined, "revision-config", vi.fn(), undefined, observer);
    const prepared: ChildConfigPrepare[] = [];
    const invocations: ChildInvoke[] = [];
    handleConfig = (_method, payload) => {
      prepared.push(childConfigPrepareSchema.parse(payload));
      return null;
    };
    handleInvocation = (_method, payload) => {
      const request = childInvokeSchema.parse(payload);
      invocations.push(request);
      return request.args[0];
    };
    await lanes.register();
    const orgId = "big";
    const token = "fixture-private-config-value";
    const config = { token };
    const scope = { ...org(orgId), config, receivedAt: performance.now() };
    await expect(lanes.invoke("run", ["first"], scope)).resolves.toBe("first");
    await expect(lanes.invoke("run", ["warm"], scope)).resolves.toBe("warm");
    await expect(
      lanes.invoke("run", ["updated"], { ...scope, config: { token: "updated" } }),
    ).resolves.toBe("updated");
    expect(prepared).toHaveLength(2);
    const [first, next] = prepared;
    expect(first).toMatchObject({ orgId, config, retire: [] });
    expect(next).toMatchObject({ orgId, config: { token: "updated" }, retire: [first?.version] });
    const versions = invocations.map((invocation) => invocation.configVersion);
    expect(versions).toEqual([first?.version, first?.version, next?.version]);
    expect(versions[2]).not.toBe(versions[0]);

    const reported = await reader.collect();
    expect(
      await total("capybara.isolation.call_overhead_seconds", { plugin: "metrics-config" }),
    ).toBe(3);
    const telemetry = JSON.stringify([reported.resourceMetrics, usage.take()]);
    for (const privateValue of [
      token,
      ...versions,
      isolatedConfigFingerprint(orgId, JSON.stringify(config)),
    ]) {
      expect(telemetry).not.toContain(privateValue);
    }
  });

  it("reports queue time, lane starts, cold waits, call overhead, lane states and usage", async () => {
    vi.useFakeTimers({ toFake: ["performance"] });
    const { usage, observer } = observed("metrics-a");
    const lanes = supervisor(undefined, "revision-a", vi.fn(), undefined, observer);
    await lanes.register();
    const held = gate();
    const started = gate();
    handleInvocation = async (_method, payload) => {
      const [arg] = (payload as Request).args;
      if (arg === "hold") {
        started.resolve();
        await held.promise;
      }
      return arg;
    };
    const plugin = { plugin: "metrics-a" };
    await expect(
      lanes.invoke("run", ["first"], { ...org("big"), receivedAt: performance.now() }),
    ).resolves.toBe("first");
    await expect(lanes.invoke("run", ["second"], org("small"))).resolves.toBe("second");
    const holding = lanes.invoke("run", ["hold"], org("big"));
    await started.promise;
    vi.advanceTimersByTime(1_500);
    expect(await total("capybara.isolation.lanes", { ...plugin, state: "busy", org: "big" })).toBe(
      1,
    );
    expect(
      await total("capybara.isolation.lanes", { ...plugin, state: "warm", org: "other" }),
    ).toBe(1);
    expect(
      await total("capybara.isolation.lane_utilization", { ...plugin, org: "big" }),
    ).toBeCloseTo(1 / 32);
    // The busy lane books its running time at the flush checkpoint.
    const flushed = usage.take().increments;
    held.resolve();
    await holding;
    expect(
      await total("capybara.isolation.lane_starts", { ...plugin, reason: "demand", org: "big" }),
    ).toBe(1);
    expect(
      await total("capybara.isolation.lane_starts", { ...plugin, reason: "registration" }),
    ).toBe(1);
    expect(
      await total("capybara.isolation.lane_start_seconds", { ...plugin, reason: "demand" }),
    ).toBe(2);
    expect(await total("capybara.isolation.cold_wait", plugin)).toBe(2);
    expect(
      await total("capybara.isolation.queue_seconds", { ...plugin, fairness_level: "org" }),
    ).toBe(3);
    expect(
      await total("capybara.isolation.queue_seconds", { ...plugin, admission_path: "fast" }),
    ).toBe(1);
    expect(
      await total("capybara.isolation.queue_seconds", { ...plugin, admission_path: "queued" }),
    ).toBe(2);
    expect(
      await total("capybara.isolation.call_overhead_seconds", { ...plugin, temperature: "cold" }),
    ).toBe(1);
    const series = (await points("capybara.isolation.queue_seconds")).filter(
      (point) => point.attributes.plugin === "metrics-a",
    );
    expect(series[0]?.attributes).toMatchObject({
      revision: "aaaaaaaaaaaa",
      lane_class: "standard",
      mode: "org",
      role: "api",
    });
    const counted = (orgId: string, counter: string) =>
      [...flushed, ...usage.take().increments]
        .filter((row) => row.orgId === orgId && row.counter === counter)
        .reduce((sum, row) => sum + row.amount, 0);
    expect(flushed.find((row) => row.counter === "busy_lane_ms")?.amount).toBe(1_500);
    expect(counted("big", "invocations")).toBe(2);
    expect(counted("small", "invocations")).toBe(1);
  });

  it("rejects when the queue is full and applies a raised queue limit to new admissions", async () => {
    // Three lanes' worth of calls per replica, one lane for the org, one call per lane.
    let limits = {
      ...STANDARD_CAPACITY,
      servingLanes: 3,
      maxLanesPerGroup: 1,
      callsPerLane: 1,
      maxQueued: 1,
    };
    const quota = new IsolatedExtensionQuota(() => limits);
    const { observer } = observed("metrics-b");
    const lanes = supervisor(quota, "revision-b", vi.fn(), undefined, observer);
    await lanes.register();
    const held = gate();
    const started = gate();
    handleInvocation = async (_method, payload) => {
      const [arg] = (payload as Request).args;
      if (arg === "hold") {
        started.resolve();
        await held.promise;
      }
      return arg;
    };
    const holding = lanes.invoke("run", ["hold"], org("a"));
    await started.promise;
    // The serving lane is full, so this call waits; the next one finds the queue full.
    const waiting = lanes.invoke("run", ["queued"], org("a"));
    await expect(lanes.invoke("run", ["third"], org("a"))).rejects.toMatchObject({
      code: "overloaded",
    });
    expect(
      await total("capybara.isolation.rejections", { plugin: "metrics-b", reason: "queue_full" }),
    ).toBe(1);
    limits = { ...limits, maxQueued: 4 };
    const raised = lanes.invoke("run", ["raised"], org("a"));
    held.resolve();
    await expect(raised).resolves.toBe("raised");
    await expect(holding).resolves.toBe("hold");
    await expect(waiting).resolves.toBe("queued");
    expect(created.filter((lane) => lane.scope === "org")).toHaveLength(1);
  });
  it("labels only the start that replaces a crashed lane as a crash and counts lane exits", async () => {
    vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
    const { observer } = observed("metrics-c");
    const onCrash = vi.fn();
    const lanes = supervisor(undefined, "revision-c", onCrash, undefined, observer);
    await lanes.register();
    const plugin = { plugin: "metrics-c" };
    await lanes.invoke("run", ["a"], org("big"));
    // The org's serving lane dies under it: an unexpected exit.
    created.at(-1)?.peer.close(new IsolatedRpcError("failed"));
    await vi.advanceTimersByTimeAsync(0);
    expect(onCrash).toHaveBeenCalledWith(1_000, "exited");
    await vi.advanceTimersByTimeAsync(1_000);
    // Another org's first lane within the crash window is ordinary demand.
    await lanes.invoke("run", ["b"], org("small"));
    // The replacement for the crashed org's lane is the crash start.
    await lanes.invoke("run", ["a"], org("big"));
    expect(
      await total("capybara.isolation.lane_starts", { ...plugin, reason: "crash", org: "big" }),
    ).toBe(1);
    expect(await total("capybara.isolation.lane_starts", { ...plugin, reason: "crash" })).toBe(1);
    expect(await total("capybara.isolation.lane_starts", { ...plugin, reason: "demand" })).toBe(2);
    expect(await total("capybara.isolation.lane_exits", { ...plugin, reason: "crash" })).toBe(1);
    // The idle lanes are reaped, and registration's control lane closed normally.
    await vi.advanceTimersByTimeAsync(STANDARD_CAPACITY.idleReapMs);
    await vi.waitFor(async () =>
      expect(await total("capybara.isolation.lane_exits", { ...plugin, reason: "idle_reap" })).toBe(
        2,
      ),
    );
    expect(
      await total("capybara.isolation.lane_exits", {
        ...plugin,
        reason: "normal",
        mode: "registration",
      }),
    ).toBe(1);
  });

  it("counts a guard capacity refusal as a failed start, not a crash, with no backoff", async () => {
    const { observer } = observed("metrics-d");
    const onCrash = vi.fn();
    const lanes = supervisor(undefined, "revision-d", onCrash, undefined, observer);
    await lanes.register();
    // A limit that frees only when sandboxes end fails the call at once (a launch-limit refusal
    // starts the lane again instead: "the guard's launch limit" below).
    vi.mocked(startExtensionSandbox).mockRejectedValueOnce(
      new ExtensionSandboxCapacityError(
        "The extension Engine guard is at its sandbox limit",
        "sandboxes",
      ),
    );
    await expect(lanes.invoke("run", ["a"], org("big"))).rejects.toBeInstanceOf(
      ExtensionSandboxCapacityError,
    );
    expect(onCrash).not.toHaveBeenCalled();
    expect(
      await total("capybara.isolation.lane_start_failures", {
        plugin: "metrics-d",
        reason: "engine_capacity",
      }),
    ).toBe(1);
    // No crash backoff: the next call starts a lane at once, as ordinary demand.
    await expect(lanes.invoke("run", ["a"], org("big"))).resolves.toBe("a");
    expect(
      await total("capybara.isolation.lane_starts", { plugin: "metrics-d", reason: "demand" }),
    ).toBe(1);
    // An ordinary start failure still backs off and says so.
    vi.mocked(startExtensionSandbox).mockRejectedValueOnce(new Error("sandbox unavailable"));
    await expect(lanes.invoke("run", ["b"], org("small"))).rejects.toThrow("sandbox unavailable");
    expect(onCrash).toHaveBeenCalledWith(1_000, "start_failed");
    expect(
      await total("capybara.isolation.lane_start_failures", {
        plugin: "metrics-d",
        reason: "error",
      }),
    ).toBe(1);
  });

  describe("the guard's launch limit (2.7c(b), with 3.1b)", () => {
    const refusal = () =>
      new ExtensionSandboxCapacityError(
        "The extension Engine guard is at its limit of 2 concurrent launches",
        "launches",
      );
    /** Serving lane starts so far (registration's control lane excluded). */
    const servingStarts = () =>
      vi.mocked(startExtensionSandbox).mock.calls.length - registrationStarts;
    let registrationStarts = 0;
    const registered = async (lanes: IsolatedLanes) => {
      await lanes.register();
      registrationStarts = vi.mocked(startExtensionSandbox).mock.calls.length;
      return lanes;
    };

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
    });

    it("doubles each pause up to 2 s and draws it from 50% to 150% of that", () => {
      const middle = () => 0.5;
      expect([0, 1, 2, 3, 4, 9].map((retry) => launchRetryPauseMs(retry, middle))).toEqual([
        LAUNCH_RETRY_MS,
        500,
        1_000,
        MAX_LAUNCH_RETRY_MS,
        MAX_LAUNCH_RETRY_MS,
        MAX_LAUNCH_RETRY_MS,
      ]);
      expect(launchRetryPauseMs(0, () => 0)).toBe(LAUNCH_RETRY_MS * 0.5);
      expect(launchRetryPauseMs(9, () => 0.999)).toBeLessThan(MAX_LAUNCH_RETRY_MS * 1.5);
    });

    it("holds a retry while a node limit refusal holds every start (3.1b M4)", async () => {
      vi.spyOn(Math, "random").mockReturnValue(0.5);
      const lanes = await registered(supervisor());
      vi.mocked(startExtensionSandbox)
        .mockRejectedValueOnce(refusal())
        .mockRejectedValueOnce(
          new ExtensionSandboxCapacityError(
            "The extension Engine guard is at its budget",
            "budget",
          ),
        );
      // Org a's lane is refused at the launch limit and will retry after 250 ms.
      const waiting = lanes.invoke("run", ["a"], org("retrying"));
      await vi.advanceTimersByTimeAsync(0);
      expect(servingStarts()).toBe(1);
      // Meanwhile org b's lane is refused for the node budget: every start holds for 1 s.
      await expect(lanes.invoke("run", ["b"], org("budget"))).rejects.toMatchObject({
        kind: "budget",
      });
      expect(servingStarts()).toBe(2);
      // Org a's retry is due at 250 ms but waits for the hold: no launch before it ends.
      await vi.advanceTimersByTimeAsync(NODE_BUDGET_RECHECK_MS - 10);
      expect(servingStarts()).toBe(2);
      await vi.advanceTimersByTimeAsync(20);
      await expect(waiting).resolves.toBe("a");
      expect(servingStarts()).toBe(3);
    });

    it("starts one lane again after refusals and serves every call waiting on it", async () => {
      const { observer } = observed("launch-a");
      const lanes = await registered(
        supervisor(undefined, "revision-launch-a", undefined, undefined, observer),
      );
      vi.mocked(startExtensionSandbox)
        .mockRejectedValueOnce(refusal())
        .mockRejectedValueOnce(refusal());
      // Two calls of one org wait on the same starting lane.
      const first = lanes.invoke("run", ["a"], org("burst"));
      const second = lanes.invoke("run", ["b"], org("burst"));
      // The first pause is at most 375 ms and the second at most 750 ms.
      await vi.advanceTimersByTimeAsync(1_200);
      await expect(first).resolves.toBe("a");
      await expect(second).resolves.toBe("b");
      // One retry in flight for the lane, not one per waiting call: three launches in all.
      expect(servingStarts()).toBe(3);
      expect(created.filter((lane) => lane.org === "burst")).toHaveLength(1);
      const retries = (outcome: string) =>
        total("capybara.isolation.launch_retries", { plugin: "launch-a", outcome });
      expect(await retries("retried")).toBe(2);
      expect(await retries("started")).toBe(1);
      expect(await retries("gave_up")).toBe(0);
      expect(
        await total("capybara.isolation.lane_start_failures", {
          plugin: "launch-a",
          reason: "engine_capacity",
        }),
      ).toBe(2);
    });

    it.each(["sandboxes", "budget"] as const)(
      "fails at once, without a retry, on the %s limit (it frees only when sandboxes end)",
      async (kind) => {
        const { observer } = observed(`launch-b-${kind}`);
        const lanes = await registered(
          supervisor(undefined, `revision-launch-b-${kind}`, undefined, undefined, observer),
        );
        vi.mocked(startExtensionSandbox).mockRejectedValueOnce(
          new ExtensionSandboxCapacityError(
            `The extension Engine guard is at its ${kind} limit`,
            kind,
          ),
        );
        await expect(lanes.invoke("run", ["v"], org(`limit-${kind}`))).rejects.toMatchObject({
          name: "ExtensionSandboxCapacityError",
          kind,
        });
        expect(servingStarts()).toBe(1);
        expect(
          await total("capybara.isolation.launch_retries", {
            plugin: `launch-b-${kind}`,
            outcome: "retried",
          }),
        ).toBe(0);
      },
    );

    it("ends a call with its deadline, and stops retrying once no call waits", async () => {
      const { observer } = observed("launch-c");
      const lanes = await registered(
        supervisor(undefined, "revision-launch-c", undefined, undefined, observer),
      );
      vi.mocked(startExtensionSandbox).mockRejectedValue(refusal());
      const pending = lanes
        .invoke("run", ["late"], { ...org("full"), deadline: performance.now() + 1_000 })
        .catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(1_000);
      const error = await pending;
      expect(error).toMatchObject({ code: "deadline" });
      expect(error).not.toBeInstanceOf(ExtensionSandboxCapacityError);
      // The next refused attempt finds no call waiting and gives up: no launches after that.
      await vi.advanceTimersByTimeAsync(LAUNCH_RETRY_MS * 1.5);
      const settled = servingStarts();
      await vi.advanceTimersByTimeAsync(10 * LAUNCH_RETRY_MS);
      expect(servingStarts()).toBe(settled);
      expect(
        await total("capybara.isolation.launch_retries", {
          plugin: "launch-c",
          outcome: "gave_up",
          reason: "no_waiters",
        }),
      ).toBe(1);
    });

    it("ends a waiting call at once when its caller aborts", async () => {
      const lanes = await registered(supervisor());
      vi.mocked(startExtensionSandbox).mockRejectedValue(refusal());
      const caller = new AbortController();
      const pending = lanes
        .invoke("run", ["gone"], org("abort", "api", caller.signal))
        .catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(LAUNCH_RETRY_MS);
      caller.abort();
      await vi.advanceTimersByTimeAsync(0);
      expect(await pending).toMatchObject({ code: "cancelled" });
    });
  });
});

describe("cold calls across replicas at the guard's launch limit (2.7c(b))", () => {
  /**
   * The guard's launch rules since 3.1b (engine-admission.ts `LaunchScheduler`): `slots` launch
   * slots shared by every replica on the node; a launch beyond them waits for a slot (demand
   * before prewarm) and is refused with a `launches` capacity error only if none frees within the
   * wait. Launches stay in flight until `release()`, so the overlap is exact.
   */
  function sharedGuard(slots = 2) {
    const held: (() => void)[] = [];
    let inFlight = 0;
    const scheduler = new LaunchScheduler(slots);
    const real = vi.mocked(startExtensionSandbox).getMockImplementation();
    vi.mocked(startExtensionSandbox).mockImplementation(async (...args) => {
      const slot = await scheduler.acquire("node", args[0].priority);
      if (!slot) {
        throw new ExtensionSandboxCapacityError(
          `The extension Engine guard is at its limit of ${slots} concurrent launches`,
          "launches",
        );
      }
      inFlight++;
      try {
        await new Promise<void>((resolve) => held.push(resolve));
        return await (real as NonNullable<typeof real>)(...args);
      } finally {
        inFlight--;
        slot();
      }
    });
    return {
      launching: () => inFlight,
      /** Lets the oldest held launch finish. */
      release: () => held.shift()?.(),
    };
  }

  it("lets the second replica's cold call wait for a launch slot instead of refusing it", async () => {
    const replica0 = supervisor(undefined, "revision-a");
    const replica1 = supervisor(undefined, "revision-a");
    await replica0.register();
    await replica1.register();
    const guard = sharedGuard();
    // Warm-up after a deploy: replica 0's first calls start lanes for two orgs and take both
    // launch slots.
    const first = replica0.invoke("run", ["a"], org("org-a"));
    const second = replica0.invoke("run", ["b"], org("org-b"));
    await vi.waitFor(() => expect(guard.launching()).toBe(2));
    // Replica 1's first call for another org needs a lane while both slots are taken.
    const third = replica1.invoke("run", ["c"], org("org-c")).catch((error: unknown) => error);
    // From here every launch finishes soon after it starts: slots free up as on a real host.
    const pump = setInterval(() => guard.release(), 5);
    try {
      await expect(first).resolves.toBe("a");
      await expect(second).resolves.toBe("b");
      // The contract: the caller waits for a slot and gets its result. Before 3.1b it got the
      // guard's refusal, ExtensionSandboxCapacityError, as in the 2.7a prod runs (one per
      // engine_capacity start failure, on both replicas, during warm-up only).
      const result = await third;
      expect(result).not.toBeInstanceOf(ExtensionSandboxCapacityError);
      expect(result).toBe("c");
    } finally {
      clearInterval(pump);
    }
  });
});

describe("lane groups and classes", () => {
  it("applies class limits and uses queue age independently of ready utilization", () => {
    const streaming = { ...manifest, provides: ["channel@1"] };
    expect(laneClassOf(streaming, "auto")).toBe("stream");
    expect(laneClassOf(streaming, "standard")).toBe("standard");
    expect(laneSlots(STANDARD_CAPACITY, "standard")).toEqual({ unary: 16, stream: 16 });
    expect(laneSlots(STANDARD_CAPACITY, "stream")).toEqual({ unary: 32, stream: 200 });

    const group = new LaneGroup("group", "org", "a");
    group.waiting.push({ queuedAt: 0 });
    group.slots.add({
      ready: true,
      closing: false,
      calls: { unary: 1, stream: 0 },
      idleSince: 0,
      unaryByPrincipal: new Map(),
    });
    expect(group.shouldGrow(STANDARD_CAPACITY, "standard", 49)).toBe(false);
    expect(group.shouldGrow(STANDARD_CAPACITY, "standard", 50)).toBe(true);
  });

  it("opens a lane for throttled time from 2.5% of elapsed time, not for short throttles (#1519 review M1)", () => {
    const grows = (throttled: number) => {
      const group = new LaneGroup("group", "org", "a");
      group.slots.add({
        ready: true,
        closing: false,
        calls: { unary: 1, stream: 0 },
        idleSince: 0,
        unaryByPrincipal: new Map<string, number>(),
        pressure: () => ({ cpu: 0.1, throttled }),
      });
      return group.shouldGrowForPressure(STANDARD_CAPACITY, "standard", 0);
    };
    expect(THROTTLED_SCALE_UP).toBe(0.025);
    // At 10 ms periods a lane can be throttled in many periods for a few ms each: 2% of its
    // time throttled stays where 5% of 100 ms periods would have stayed.
    expect(grows(0.02)).toBe(false);
    expect(grows(THROTTLED_SCALE_UP)).toBe(true);
  });

  it("keeps a dominant principal together as members arrive, until its work drains", () => {
    const group = new LaneGroup("group", "org", "a");
    const limits = { ...STANDARD_CAPACITY, callsPerLane: 8 };
    const lane = (cpu: number) => ({
      ready: true,
      closing: false,
      calls: { unary: 0, stream: 0 },
      idleSince: 0,
      unaryByPrincipal: new Map<string, number>(),
      pressure: () => ({ cpu, throttled: 0 }),
    });
    const first = lane(0.8);
    const second = lane(0.1);
    group.slots.add(first);
    group.slots.add(second);
    // The heavy burst initially has four calls on one lane. Its reservations then fall
    // below the share while new members keep arriving.
    for (let i = 0; i < 4; i++) group.changeReservation(first, "unary", "heavy", 1);
    expect(group.pickSlot("unary", "heavy", true, limits, "standard", 0)).toBe(first);
    for (let i = 0; i < 3; i++) group.changeReservation(first, "unary", "heavy", -1);
    for (const member of ["member-a", "member-b", "member-c"]) {
      group.changeWaiting(member, 1);
      expect(group.pickSlot("unary", member, true, limits, "standard", 0)).toBe(second);
      expect(group.pickSlot("unary", "heavy", true, limits, "standard", 0)).toBe(first);
      for (let i = 0; i < 3; i++) group.changeReservation(first, "unary", "heavy", 1);
      expect(group.pickSlot("unary", "heavy", true, limits, "standard", 0)).toBe(second);
      for (let i = 0; i < 3; i++) group.changeReservation(first, "unary", "heavy", -1);
      group.changeWaiting(member, -1);
    }
    group.changeReservation(first, "unary", "heavy", -1);
    expect(group.pickSlot("unary", "heavy", true, limits, "standard", 0)).toBe(second);
    group.changeReservation(first, "unary", "heavy", 1);
    expect(group.pickSlot("unary", "heavy", true, limits, "standard", 0)).toBe(second);
  });

  it("keeps a burst on its home lane when its in-flight calls all finish while more wait", () => {
    const group = new LaneGroup("group", "org", "a");
    const limits = { ...STANDARD_CAPACITY, callsPerLane: 8 };
    const lane = (cpu: number) => ({
      ready: true,
      closing: false,
      calls: { unary: 0, stream: 0 },
      idleSince: 0,
      unaryByPrincipal: new Map<string, number>(),
      pressure: () => ({ cpu, throttled: 0 }),
    });
    const home = lane(0.6);
    const cool = lane(0.1);
    const cooler = lane(0);
    group.slots.add(home);
    group.slots.add(cool);
    group.slots.add(cooler);
    const reserve = (principal: string) => {
      const slot = group.pickSlot("unary", principal, true, limits, "standard", 0);
      if (!slot) throw new Error(`No lane for ${principal}`);
      group.changeReservation(slot, "unary", principal, 1);
      return slot;
    };
    // Six heavy calls queue at once (above the 4-slot share) and the first claims the
    // emptiest lane; the rest of its share follows there.
    for (let i = 0; i < 6; i++) group.changeWaiting("heavy", 1);
    const first = reserve("heavy");
    expect(first).toBe(cooler);
    group.changeWaiting("heavy", -1);
    for (let i = 0; i < 3; i++) {
      expect(reserve("heavy")).toBe(cooler);
      group.changeWaiting("heavy", -1);
    }
    // All four finish together, e.g. after a kernel pause, while two heavy calls still wait.
    for (let i = 0; i < 4; i++) group.changeReservation(cooler, "unary", "heavy", -1);
    // A member arriving now avoids the idle home lane even though it is the coolest.
    group.changeWaiting("member", 1);
    expect(reserve("member")).toBe(cool);
    group.changeWaiting("member", -1);
    // The concurrency rises again: the burst returns to its home, not to a cooler lane.
    expect(reserve("heavy")).toBe(cooler);
    group.changeWaiting("heavy", -1);
    expect(reserve("heavy")).toBe(cooler);
    group.changeWaiting("heavy", -1);
    for (let i = 0; i < 2; i++) group.changeReservation(cooler, "unary", "heavy", -1);
    group.changeReservation(cool, "unary", "member", -1);
    // Fully drained, the burst has no home: the next heavy call goes by load again.
    home.pressure = () => ({ cpu: 0, throttled: 0 });
    cooler.pressure = () => ({ cpu: 0.6, throttled: 0 });
    for (let i = 0; i < 6; i++) group.changeWaiting("heavy", 1);
    expect(reserve("heavy")).toBe(home);
    // A home lane that leaves the group releases the burst to pick a new one.
    group.slots.delete(home);
    group.forgetSlot(home);
    expect(reserve("heavy")).toBe(cool);
    expect(reserve("heavy")).toBe(cool);
  });

  it("drops a burst's home when the call that picked it is refused before it queues", () => {
    const group = new LaneGroup("group", "org", "a");
    // One slot per lane makes the share one call, so a single call already counts as a burst.
    const limits = { ...STANDARD_CAPACITY, callsPerLane: 1 };
    const lane = (cpu: number) => ({
      ready: true,
      closing: false,
      calls: { unary: 0, stream: 0 },
      idleSince: 0,
      unaryByPrincipal: new Map<string, number>(),
      pressure: () => ({ cpu, throttled: 0 }),
    });
    const cool = lane(0);
    const warm = lane(0.5);
    group.slots.add(cool);
    group.slots.add(warm);
    expect(group.pickSlot("unary", "burst", true, limits, "standard", 0)).toBe(cool);
    // While the burst keeps that home, other callers avoid it.
    expect(group.pickSlot("unary", "member", true, limits, "standard", 0)).toBe(warm);
    // The kernel refuses the burst's call with queue_full: it never queued or reserved.
    group.forgetIfDrained("burst");
    group.forgetIfDrained("member");
    expect(group.pickSlot("unary", "member", true, limits, "standard", 0)).toBe(cool);
  });

  it.each([3, 4])(
    "contains forged high and low pressure with %i serving lanes",
    async (servingLanes) => {
      vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
      const quota = new IsolatedExtensionQuota(() => ({
        ...STANDARD_CAPACITY,
        servingLanes,
        maxLanesPerGroup: 2,
        startsPerSecond: 2,
      }));
      const lanes = supervisor(quota);
      await lanes.register();
      await lanes.invoke("run", ["a"], org("a"));
      await lanes.invoke("run", ["b"], org("b"));
      const a = created.find((lane) => lane.org === "a");
      const b = created.find((lane) => lane.org === "b");
      if (!a || !b) throw new Error("Expected both org lanes");
      const entered = gate();
      const release = gate();
      handleInvocation = async (_method, payload) => {
        if ((payload as Request).args[0] === "heavy") {
          entered.resolve();
          await release.promise;
        }
      };
      const busy = lanes.invoke("run", ["heavy"], org("a"));
      const signalPressure = (
        lane: FixtureLane,
        stamp: number,
        usage: number,
        throttledUsec: number,
      ) => {
        lane.stderr.write(`capybara-cpu-v2 ${stamp} ${usage} ${throttledUsec} 5000 10000\n`);
      };
      try {
        await entered.promise;
        signalPressure(a, 1_000_000, 0, 0);
        signalPressure(b, 1_000_000, 0, 0);
        await vi.advanceTimersByTimeAsync(500);
        // Consume the available start token, without retaining a process charge.
        const start = quota.process("serving");
        expect(start).toBeDefined();
        start?.release();
        // 3% of the second throttled, at 9% CPU of its quota
        signalPressure(a, 2_000_000, 45_000, 30_000);
        signalPressure(b, 2_000_000, 0, 0);
        await vi.advanceTimersByTimeAsync(499);
        expect(created.filter((slot) => slot.org === "a")).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(1);
        const second = created.filter((slot) => slot.org === "a")[1];
        if (!second) throw new Error("Throttling should open a lane even below the CPU threshold");
        signalPressure(second, 1_000_000, 0, 0);
        await vi.advanceTimersByTimeAsync(500);
        signalPressure(a, 3_000_000, 90_000, 60_000);
        signalPressure(second, 2_000_000, 400_000, 30_000);
        await vi.advanceTimersByTimeAsync(500);
        expect(created.filter((slot) => slot.org === "a")).toHaveLength(2);
        expect(created.filter((slot) => slot.org === "b")).toEqual([b]);
        expect(live.has(b.peer)).toBe(true);
        await lanes.invoke("run", ["member-a"], {
          ...org("a"),
          admission: { accountId: "member-a" },
        });
        expect(a.invoked.concat(second.invoked)).toContain("member-a");
        expect(b.invoked).toEqual(["b"]);
        // A forged low sample from A cannot pull B's calls out of its org lane.
        signalPressure(a, 4_000_000, 90_000, 60_000);
        await lanes.invoke("run", ["member-b"], org("b"));
        expect(b.invoked).toEqual(["b", "member-b"]);
      } finally {
        release.resolve();
        await busy;
      }
    },
  );

  it("holds pressure-triggered growth behind the revision's crash backoff", async () => {
    vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
    const quota = new IsolatedExtensionQuota();
    const lanes = supervisor(quota);
    await lanes.register();
    await lanes.invoke("run", ["warm"], org("a"));
    const lane = created.find((slot) => slot.org === "a");
    if (!lane) throw new Error("Expected a warm lane");
    const entered = gate();
    const release = gate();
    handleInvocation = async () => {
      entered.resolve();
      await release.promise;
    };
    const active = lanes.invoke("run", ["busy"], org("a"));
    try {
      await entered.promise;
      const backoff = quota.crashed("revision-a");
      lane.stderr.write("capybara-cpu-v2 1000000 0 0 5000 10000\n");
      await vi.advanceTimersByTimeAsync(backoff / 2);
      lane.stderr.write("capybara-cpu-v2 2000000 400000 0 5000 10000\n");
      await vi.advanceTimersByTimeAsync(0);
      expect(created.filter((slot) => slot.org === "a")).toEqual([lane]);
      await vi.advanceTimersByTimeAsync(backoff / 2);
      lane.stderr.write("capybara-cpu-v2 3000000 800000 0 5000 10000\n");
      await vi.advanceTimersByTimeAsync(0);
      expect(created.filter((slot) => slot.org === "a")).toHaveLength(2);
    } finally {
      release.resolve();
      await active;
    }
  });

  it("keeps an existing lane within the slots it was created for when the capacity grows (#1859 follow-up L1)", async () => {
    const capacity = {
      ...STANDARD_CAPACITY,
      maxLanesPerGroup: 1,
      standardStreamsPerLane: 1,
    };
    const quota = new IsolatedExtensionQuota(() => capacity);
    const lanes = supervisor(quota);
    await lanes.register();
    const release = gate();
    handleInvocation = async (_method, payload) => {
      const [name] = (payload as Request).args;
      if (String(name).startsWith("hold")) await release.promise;
      return name;
    };
    const stream = (name: string) => lanes.invoke("run", [name], { ...org("a"), work: "stream" });
    type SlotState = {
      calls: Record<"unary" | "stream", number>;
      slots?: Record<"unary" | "stream", number>;
    };
    const slotStates = (): SlotState[] => {
      const groups = (lanes as unknown as { groups: Map<string, { slots: Set<SlotState> }> })
        .groups;
      return [...groups.values()].flatMap((group) => [...group.slots]);
    };
    const invoked = () => created.flatMap((lane) => lane.invoked);
    const held = [stream("hold-1")];
    try {
      await vi.waitFor(() => expect(invoked()).toContain("hold-1"));
      const [old] = slotStates();
      // the hot capacity grows (two streams a lane, two lanes): the existing lane keeps the one
      // stream its RPC peer was built for, so both new streams go to a new lane
      capacity.standardStreamsPerLane = 2;
      capacity.maxLanesPerGroup = 2;
      held.push(stream("hold-2"), stream("hold-3"));
      await vi.waitFor(() =>
        expect(invoked()).toEqual(expect.arrayContaining(["hold-2", "hold-3"])),
      );
      const states = slotStates();
      expect(states).toHaveLength(2);
      expect(old).toMatchObject({ calls: { stream: 1 }, slots: { stream: 1 } });
      const added = states.find((state) => state !== old);
      expect(added).toMatchObject({ calls: { stream: 2 }, slots: { stream: 2 } });
    } finally {
      release.resolve();
      await Promise.all(held);
    }
  });

  it("admits a stream with every unary slot busy", async () => {
    const quota = new IsolatedExtensionQuota(() => ({
      ...STANDARD_CAPACITY,
      maxLanesPerGroup: 1,
      callsPerLane: 1,
      standardStreamsPerLane: 1,
    }));
    const lanes = supervisor(quota);
    await lanes.register();
    const started = gate();
    const release = gate();
    handleInvocation = async (_method, payload) => {
      const [name] = (payload as Request).args;
      if (name === "unary") {
        started.resolve();
        await release.promise;
      }
      return name;
    };
    const unary = lanes.invoke("run", ["unary"], org("a"));
    try {
      await started.promise;
      await expect(lanes.invoke("run", ["stream"], { ...org("a"), work: "stream" })).resolves.toBe(
        "stream",
      );
      expect(created.filter(({ scope }) => scope === "org")).toHaveLength(1);
    } finally {
      release.resolve();
      await unary;
    }
  });
  it("keeps more than 32 stream calls in flight on one stream lane", async () => {
    const quota = new IsolatedExtensionQuota(() => ({
      ...STANDARD_CAPACITY,
      laneClass: "stream",
      maxLanesPerGroup: 1,
    }));
    const lanes = supervisor(quota);
    await lanes.register();
    await lanes.invoke("run", [], org("a"));
    const entered = gate();
    const release = gate();
    let count = 0;
    handleInvocation = async () => {
      if (++count === 40) entered.resolve();
      await release.promise;
    };
    const calls = Promise.all(
      Array.from({ length: 40 }, (_, index) =>
        lanes.invoke("run", [], {
          ...org("a"),
          work: "stream",
          admission: { accountId: `member-${index}` },
        }),
      ),
    );
    try {
      await Promise.race([entered.promise, calls]);
      expect(count).toBe(40);
      expect(created.filter(({ scope }) => scope === "org")).toHaveLength(1);
    } finally {
      release.resolve();
      await calls;
    }
  });

  it("shares an org lane across roles and initializes a new child after reclaiming the slot", async () => {
    const quota = new IsolatedExtensionQuota(() => ({ ...STANDARD_CAPACITY, servingLanes: 1 }));
    const lanes = supervisor(quota);
    await lanes.register();
    await lanes.invoke("run", ["a"], org("a"));
    const first = created.at(-1);
    await lanes.invoke("run", ["worker"], org("a", "worker"));
    expect(created.at(-1)).toBe(first);
    await lanes.invoke("run", ["b"], org("b"));
    expect(first && live.has(first.peer)).toBe(false);
    const second = created.at(-1);
    expect(second?.peer).not.toBe(first?.peer);
    expect(second?.init).toMatchObject({ mode: "org", orgId: "b" });
    await lanes.invoke("run", ["deployment"], { mode: "deployment", role: "worker" });
    expect(second && live.has(second.peer)).toBe(false);
    expect(created.at(-1)?.peer).not.toBe(second?.peer);
    expect(created.at(-1)?.init).toMatchObject({ mode: "deployment" });
    expect(created.at(-1)?.init).not.toHaveProperty("orgId");
  });

  it("grows a busy group and reaps only idle slots after sustained low load", async () => {
    vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
    const quota = new IsolatedExtensionQuota(() => ({
      ...STANDARD_CAPACITY,
      servingLanes: 2,
      maxLanesPerGroup: 2,
      callsPerLane: 2,
      idleReapMs: 120_000,
    }));
    const lanes = supervisor(quota);
    await lanes.register();
    await lanes.invoke("run", ["warm"], org("a"));
    const busy = created.at(-1);
    const started = gate();
    const release = gate();
    let count = 0;
    handleInvocation = async () => {
      if (++count === 2) started.resolve();
      await release.promise;
    };
    const active = Promise.all([
      lanes.invoke("run", [], org("a")),
      lanes.invoke("run", [], org("a")),
    ]);
    try {
      await started.promise;
      await vi.advanceTimersByTimeAsync(0);
      expect(created.filter(({ scope }) => scope === "org")).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(busy && live.has(busy.peer)).toBe(true);
      expect(created.filter(({ scope, peer }) => scope === "org" && live.has(peer))).toHaveLength(
        2,
      );
    } finally {
      release.resolve();
      await active;
    }
    await vi.advanceTimersByTimeAsync(59_000);
    const oneStarted = gate();
    const finishOne = gate();
    handleInvocation = async () => {
      oneStarted.resolve();
      await finishOne.promise;
    };
    const one = lanes.invoke("run", [], org("a"));
    try {
      await oneStarted.promise;
      await vi.advanceTimersByTimeAsync(1_000);
      expect(busy && live.has(busy.peer)).toBe(true);
      expect(created.filter(({ scope, peer }) => scope === "org" && live.has(peer))).toHaveLength(
        1,
      );
    } finally {
      finishOne.resolve();
      await one;
    }
  });

  it("keeps the last lane warm through low load and reaps it only after the default idle timeout", async () => {
    vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
    const lanes = supervisor();
    await lanes.register();
    await lanes.invoke("run", [], org("a"));
    const original = created.at(-1);
    for (let round = 0; round < 3; round++) {
      await vi.advanceTimersByTimeAsync(30_000);
      await lanes.invoke("run", [], org("a"));
      expect(created.at(-1)).toBe(original);
    }
    await vi.advanceTimersByTimeAsync(STANDARD_CAPACITY.idleReapMs - 1);
    expect(original && live.has(original.peer)).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(live.size).toBe(0);
  });

  it("counts pending lane capacity during a slow start beyond the queue growth threshold", async () => {
    vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
    const quota = new IsolatedExtensionQuota(() => ({
      ...STANDARD_CAPACITY,
      callsPerLane: 2,
    }));
    const lanes = supervisor(quota);
    await lanes.register();
    const blocked = gate();
    beforeInitialize = () => blocked.promise;
    const calls = Promise.all(
      Array.from({ length: 4 }, (_, index) => lanes.invoke("run", [index], org("a"))),
    );
    try {
      await vi.advanceTimersByTimeAsync(STANDARD_CAPACITY.scaleUpQueueMs + 1);
      expect(created.filter(({ scope }) => scope === "org")).toHaveLength(2);
    } finally {
      blocked.resolve();
      await calls;
    }
  });

  it("refuses the 33rd concurrent callback on a standard lane", async () => {
    const entered = gate();
    const release = gate();
    let admitted = 0;
    const quota = new IsolatedExtensionQuota(() => ({
      ...STANDARD_CAPACITY,
      // Give the RPC peer room to deliver more than 32 so the broker limit owns the refusal.
      callsPerLane: 32,
    }));
    const lanes = supervisor(quota, "revision-a", vi.fn(), async () => {
      if (++admitted > 32) return "unexpected callback";
      if (admitted === 32) entered.resolve();
      await release.promise;
      return "accepted";
    });
    await lanes.register();
    handleInvocation = async (_method, payload) => {
      const { invocation, args } = payload as Request;
      const [name] = args as [string];
      const lane = created.find((entry) => entry.invoked.includes(name));
      if (!lane) throw new Error("Expected a serving lane");
      const request = () => lane.peer.call("broker.scope", { invocation, args: [] });
      // Four principals each hold their 8 permits (#1519): together the extension's 32.
      const pending = Array.from({ length: 8 }, request);
      try {
        await entered.promise;
        // a principal over its permits is refused at the hard limit
        if (name === "p0") await expect(request()).rejects.toMatchObject({ code: "overloaded" });
      } finally {
        release.resolve();
        await Promise.allSettled(pending);
      }
      return name;
    };
    await Promise.all(
      ["p0", "p1", "p2", "p3"].map((name) =>
        lanes.invoke("run", [name], { ...org("a"), admission: { accountId: name } }),
      ),
    );
    expect(admitted).toBe(32);
  });

  it("reaps an idle slot at the configured idle timeout", async () => {
    vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
    const quota = new IsolatedExtensionQuota(() => ({ ...STANDARD_CAPACITY, idleReapMs: 1_000 }));
    const lanes = supervisor(quota);
    await lanes.register();
    await lanes.invoke("run", [], org("a"));
    await vi.advanceTimersByTimeAsync(999);
    expect(live.size).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(live.size).toBe(0);
  });

  it("clears an idle wakeup and a pending start on revocation", async () => {
    vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
    const quota = new IsolatedExtensionQuota(() => ({ ...STANDARD_CAPACITY, startsPerSecond: 1 }));
    const lanes = supervisor(quota);
    await lanes.register();
    await lanes.invoke("run", ["warm"], org("a"));
    const queued = lanes.invoke("run", ["cold"], org("b"));
    const refusal = expect(queued).rejects.toMatchObject({ code: "refused" });
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBeGreaterThan(1);
    lanes.revokeOrg();
    await refusal;
    await vi.advanceTimersByTimeAsync(0);
    expect(live.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("awaits child teardown and clears the scale timer on shutdown", async () => {
    vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
    const lanes = supervisor();
    await lanes.register();
    await lanes.invoke("run", ["warm"], org("a"));
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    await lanes.close();
    expect(live.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("charges standard and stream lanes against the same class-sized frame burst", () => {
    vi.useFakeTimers({ toFake: ["performance"] });
    const quota = new IsolatedExtensionQuota();
    const standard = quota.process("serving", "standard");
    const faster = quota.process("serving", "stream");
    if (!standard || !faster) throw new Error("Expected both lanes to start");
    try {
      for (let i = 0; i < 2_500; i++) {
        expect(standard.budget.take(1)).toBe(true);
        for (let j = 0; j < 4; j++) expect(faster.budget.take(1)).toBe(true);
      }
      expect(standard.budget.take(1)).toBe(false);
      expect(faster.budget.take(1)).toBe(false);
    } finally {
      standard.release();
      faster.release();
    }
    const stream = new IsolatedExtensionQuota().process("serving", "stream");
    if (!stream) throw new Error("Expected a stream lane");
    try {
      for (let i = 0; i < 20_000; i++)
        if (!stream.budget.take(1)) throw new Error(`Frame ${i} refused`);
      expect(stream.budget.take(1)).toBe(false);
      vi.advanceTimersByTime(1_000);
      expect(stream.budget.take(64 * 1024 * 1024)).toBe(true);
      expect(stream.budget.take(1)).toBe(false);
    } finally {
      stream.release();
    }
  });
});

it("spends cold lane wait before sending the codec RPC and clamps its maximum", async () => {
  vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
  const lanes = supervisor();
  await lanes.register();
  const beforeReady = gate();
  const starting = gate();
  beforeInitialize = (orgId) => {
    if (orgId !== "deadline-org") return;
    starting.resolve();
    return beforeReady.promise;
  };
  const calls = vi.spyOn(IsolatedRpcPeer.prototype, "call");
  const pending = lanes.invoke("run", ["answer"], {
    ...org("deadline-org"),
    deadline: performance.now() + 80_000,
  });
  await starting.promise;
  await vi.advanceTimersByTimeAsync(250);
  beforeReady.resolve();
  await expect(pending).resolves.toBe("answer");
  expect(calls.mock.calls.find(([method]) => method === "invoke")?.[2]?.timeoutMs).toBe(59_750);
});

it("does not dispatch after a deadline reached in the cold lane wait", async () => {
  vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
  const lanes = supervisor();
  await lanes.register();
  const beforeReady = gate();
  const starting = gate();
  beforeInitialize = (orgId) => {
    if (orgId !== "deadline-org") return;
    starting.resolve();
    return beforeReady.promise;
  };
  const calls = vi.spyOn(IsolatedRpcPeer.prototype, "call");
  // The call's own deadline aborts the wait with a TimeoutError, as AbortSignal.timeout did.
  const waits = vi.spyOn(
    lanes as unknown as { waitForServingLane(...args: unknown[]): Promise<unknown> },
    "waitForServingLane",
  );
  const pending = lanes.invoke("run", ["never sent"], {
    ...org("deadline-org"),
    deadline: performance.now() + 50,
  });
  await starting.promise;
  const checked = expect(pending).rejects.toMatchObject({ code: "deadline" });
  await vi.advanceTimersByTimeAsync(50);
  const waited = waits.mock.calls[0]?.[3] as AbortSignal | undefined;
  expect(waited?.reason).toMatchObject({ name: "TimeoutError" });
  beforeReady.resolve();
  await checked;
  expect(calls.mock.calls.some(([method]) => method === "invoke")).toBe(false);
});

it("keeps the 60-second RPC budget for calls without a codec deadline", async () => {
  const lanes = supervisor();
  await lanes.register();
  const calls = vi.spyOn(IsolatedRpcPeer.prototype, "call");
  await expect(lanes.invoke("run", ["answer"], org("legacy"))).resolves.toBe("answer");
  const call = calls.mock.calls.find(([method]) => method === "invoke");
  expect(call?.[2]?.timeoutMs ?? 60_000).toBeGreaterThan(59_000);
  expect(call?.[2]?.timeoutMs ?? 60_000).toBeLessThanOrEqual(60_000);
});

it("leases a stream invocation past the unary ceiling in unary terms (plan task 3.2b)", async () => {
  const lanes = supervisor();
  await lanes.register();
  const calls = vi.spyOn(IsolatedRpcPeer.prototype, "call");
  await expect(
    lanes.invoke("run", ["answer"], {
      ...org("leased"),
      work: "stream",
      lease: { hardMs: 900_000 },
    }),
  ).resolves.toBe("answer");
  const options = calls.mock.calls.find(([method]) => method === "invoke")?.[2];
  // each term is at most the unary ceiling; the hard limit is the lease's
  expect(options?.timeoutMs).toBeLessThanOrEqual(60_000);
  expect(options?.lease?.hardMs).toBeGreaterThan(899_000);
  expect(options?.lease?.hardMs).toBeLessThanOrEqual(900_000);
});

describe("local service request deadlines", () => {
  const answerMarginMs = 1_000;
  const requestMs = 90_000;
  const captureMs = serviceCaptureMs(requestMs, answerMarginMs);
  const orgId = "request-org";
  const revision = "revision-a";
  const provider = "device-local";
  const protocol = DEVICE_DIAL_IN_PROTOCOL;
  const descriptor = parseDeviceDescriptor(
    provider,
    {
      declarations: {
        owner: true,
        privateHosts: true,
        outsideSandbox: true,
        hostServices: true,
        egressAllowlist: false,
      },
      methods: Object.keys(deviceProviderCodec.methods).filter((m) => !m.endsWith(".leased")),
    },
    { protocol },
  );

  it.each([
    [29_000, 60_000, "serviceRequest"],
    [29_001, 60_001, "serviceRequest.leased"],
  ] as const)("selects the method using the capture budget for %i ms", (work, budget, method) => {
    const capture = serviceCaptureMs(work, answerMarginMs);
    expect(capture).toBe(budget);
    expect(scheduledDeviceMethod("serviceRequest", capture)).toBe(method);
    expect(scheduledDeviceMethod("create", capture)).toBe("create");
  });

  it("starts the execution limit at readiness without banking unused startup time", () => {
    let now = 0;
    const codec = new CodecInvocation(
      { invocation: "limit", mode: "org", orgId, role: "gateway", revision },
      {
        now: () => now,
        parentDeadline: 120_000,
        laneStartBudgetMs: LANE_COLD_START_BUDGET_MS,
        maxTimeoutMs: deviceProviderCodec.methods.serviceRequest.maxTimeoutMs,
        maxReferences: 1,
      },
    );
    try {
      expect(codec.deadline).toBe(10_000);
      now = 4_000;
      codec.laneReady();
      expect(codec.deadline).toBe(64_000);
    } finally {
      codec.close();
    }
  });

  it.each(["early reply", "late reply", "short parent", "cold timeout"] as const)(
    "keeps startup and execution deadlines separate through the local broker (%s)",
    async (scenario) => {
      vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
      const host = { plugin: provider, revision, current: () => true };
      const broker: BrokerCall = (method, args, scope, signal, peer) =>
        dispatchDeviceStep(method, args, scope, signal, peer, host);
      const lanes = supervisor(undefined, revision, undefined, broker);
      await lanes.register();
      const calls = vi.spyOn(IsolatedRpcPeer.prototype, "call");
      const initialize = gate();
      const answer = gate();
      const starting = gate();
      const entered = gate();
      const sent = gate();
      const connection = {
        machineId: "00000000-0000-4000-8000-000000000007",
        connectionId: "8b5ba645-21fa-4528-9456-f2377cbe0349",
        leaseGeneration: "lease7",
      };
      const route = {
        ...connection,
        orgId,
        accountId: "owner",
        deviceId: "device",
        instanceId: "instance",
        generation: "7",
        epoch: "epoch",
        maxFrameBytes: 65_536,
      };
      const queuedAt = 1_000_000;
      const send = vi.fn(async () => {
        sent.resolve();
        await answer.promise;
        return { type: "res", id: "r1", body: { ok: true, result: { body: "b2s=" } } };
      });
      beforeInitialize = (org) => {
        if (org !== orgId) return;
        starting.resolve();
        return initialize.promise;
      };
      handleInvocation = async (_method, payload) => {
        const { invocation, args } = payload as Request;
        const lane = created.at(-1);
        if (!lane) throw new Error("Expected a serving lane");
        entered.resolve();
        // Hold the child before its first step to isolate parent expiry from send-time refusal.
        if (scenario === "short parent") return answer.promise.then(() => null);
        const reply = await lane.peer.call("broker.device.step", { invocation, args });
        return (reply as { value: unknown }).value;
      };

      const t0 = performance.now();
      const parentDeadline = t0 + (scenario === "short parent" ? 8_000 : captureMs);
      const method = scheduledDeviceMethod("serviceRequest", captureMs);
      const codec = new CodecInvocation<unknown, unknown>(
        { invocation: "request", mode: "org", orgId, role: "gateway", revision },
        {
          parentDeadline,
          maxTimeoutMs: deviceProviderCodec.methods[method].maxTimeoutMs,
          laneStartBudgetMs: LANE_COLD_START_BUDGET_MS,
          maxReferences: 1,
        },
      );
      const dispose = vi.fn();
      const stop = new AbortController();
      await vi.advanceTimersByTimeAsync(1_000);
      const pending = withOrgScope(orgId, () =>
        runDeviceBroker(
          {
            ...route,
            provider,
            connection,
            revision,
            point: deviceProviderCodec.point,
            holder: "holder",
            principal: { kind: "account", accountId: route.accountId, conversationId: "conv" },
            method: "serviceRequest",
            parentDeadline,
            signal: stop.signal,
            check: async () => {},
            dispose,
          },
          {
            codec,
            lanes,
            effective: async () => ({
              engine: {
                kind: "device-local",
                descriptor,
                protocol,
                budget: new CodecSinkBudget(),
                timeoutMs: captureMs,
                args: {
                  h: { id: route.instanceId },
                  name: "demo.echo",
                  body: new Uint8Array([1]),
                  timeoutMs: requestMs,
                },
                gateway: {
                  ...route,
                  current: async () => route,
                  answerMarginMs,
                  queuedAt,
                  now: () => queuedAt + (performance.now() - t0),
                  requestId: () => "r1",
                  send,
                },
              },
            }),
          },
        ),
      ).then(
        (outcome) => ({ outcome }),
        () => ({ rejected: true }),
      );
      try {
        await Promise.race([starting.promise, pending]);
        expect(codec.signal.aborted).toBe(false);
        expect(codec.deadline - t0).toBe(scenario === "short parent" ? 8_000 : 10_000);
        if (scenario === "cold timeout") {
          await vi.advanceTimersByTimeAsync(9_001);
          initialize.resolve();
          expect(await pending).toEqual({ rejected: true });
          expect(codec.signal.reason).toBeInstanceOf(IsolatedLaneColdStart);
          expect(calls.mock.calls.some(([name]) => name === "invoke")).toBe(false);
          expect(send).not.toHaveBeenCalled();
          return;
        }

        await vi.advanceTimersByTimeAsync(3_000);
        initialize.resolve();
        await Promise.race([entered.promise, pending]);
        expect(performance.now() - t0).toBe(4_000);
        const rpc = calls.mock.calls.find(([name]) => name === "invoke")?.[2];
        expect(codec.deadline).toBe(parentDeadline);
        if (scenario === "short parent") {
          expect(rpc?.lease?.hardMs).toBe(4_000);
          await vi.advanceTimersByTimeAsync(3_999);
          expect(codec.signal.aborted).toBe(false);
          await vi.advanceTimersByTimeAsync(1);
          expect(codec.signal.reason).toMatchObject({ code: "deadline" });
          expect(codec.signal.reason).not.toBeInstanceOf(IsolatedLaneColdStart);
          answer.resolve();
          expect(await pending).toEqual({ rejected: true });
          expect(send).not.toHaveBeenCalled();
          return;
        }

        await Promise.race([sent.promise, pending]);
        expect(send).toHaveBeenCalledOnce();
        expect(performance.now() - t0).toBe(4_000);
        // Both replies use the capture clock. The later one is only seven seconds after ready.
        const replyAt = scenario === "early reply" ? 5_000 : 11_000;
        await vi.advanceTimersByTimeAsync(replyAt - 4_000);
        expect(performance.now() - t0).toBe(replyAt);
        answer.resolve();
        const result = await pending;
        const expected = {
          outcome: { method: "serviceRequest", ok: true, value: new Uint8Array([111, 107]) },
        };
        if (scenario === "early reply") {
          expect(result).toEqual(expected);
        } else {
          expect({ result, term: rpc?.timeoutMs, hard: rpc?.lease?.hardMs }).toEqual({
            result: expected,
            term: 60_000,
            hard: 117_000,
          });
        }
      } finally {
        initialize.resolve();
        answer.resolve();
        stop.abort();
        await pending;
        codec.close();
        expect(dispose).toHaveBeenCalledOnce();
        expect(codec.referenceCount).toBe(0);
      }
    },
  );

  it.each(["caller cap", "queue time", "holder revocation"] as const)(
    "enforces %s on a queued leased local service request",
    async (scenario) => {
      vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
      const quota = new IsolatedExtensionQuota(() => ({
        ...STANDARD_CAPACITY,
        maxLanesPerGroup: 1,
        standardStreamsPerLane: 1,
      }));
      const host = { plugin: provider, revision, current: () => true };
      const broker: BrokerCall = (method, args, scope, signal, peer) =>
        dispatchDeviceStep(method, args, scope, signal, peer, host);
      const lanes = supervisor(quota, revision, undefined, broker);
      await lanes.register();
      const busy = gate();
      const release = gate();
      const entered = gate();
      const resume = gate();
      let step!: () => Promise<unknown>;
      let childSignal!: AbortSignal;
      handleInvocation = async (_method, payload, signal) => {
        const { invocation, args } = payload as Request;
        if (args[0] === "busy") {
          busy.resolve();
          await release.promise;
          return "busy";
        }
        const lane = created.find((item) => item.org === orgId);
        if (!lane) throw new Error("Expected a serving lane");
        childSignal = signal;
        step = () => lane.peer.call("broker.device.step", { invocation, args });
        entered.resolve();
        await resume.promise;
        if (scenario !== "queue time") return null;
        return ((await step()) as { value: unknown }).value;
      };

      const connection = {
        machineId: "00000000-0000-4000-8000-000000000007",
        connectionId: "8b5ba645-21fa-4528-9456-f2377cbe0349",
        leaseGeneration: "lease7",
      };
      const route = {
        ...connection,
        orgId,
        accountId: "owner",
        deviceId: "device",
        instanceId: "instance",
        generation: "7",
        epoch: "epoch",
        maxFrameBytes: 65_536,
      };
      const queuedAt = 1_000_000;
      const send = vi.fn(async () => ({
        type: "res",
        id: "r1",
        body: { ok: true, result: { body: "b2s=" } },
      }));
      const dispose = vi.fn();
      const holder = new AbortController();
      const t0 = performance.now();
      // The binding always has 121 s. Only the codec sees the independent caller cap.
      expect(captureMs).toBe(121_000);
      const callerMs = scenario === "caller cap" ? 15_000 : captureMs;
      const codec = new CodecInvocation<unknown, unknown>(
        { invocation: "queued", mode: "org", orgId, role: "gateway", revision },
        {
          parentDeadline: t0 + callerMs,
          maxTimeoutMs: deviceProviderCodec.methods["serviceRequest.leased"].maxTimeoutMs,
          laneStartBudgetMs: LANE_COLD_START_BUDGET_MS,
          maxReferences: 1,
        },
      );
      const first = lanes.invoke("run", ["busy"], { ...org(orgId, "gateway"), work: "stream" });
      await Promise.race([busy.promise, first]);
      const calls = vi.spyOn(IsolatedRpcPeer.prototype, "call");
      await vi.advanceTimersByTimeAsync(1_000);
      const pending = withOrgScope(orgId, () =>
        runDeviceBroker(
          {
            ...route,
            provider,
            connection,
            revision,
            point: deviceProviderCodec.point,
            holder: "holder",
            principal: { kind: "account", accountId: route.accountId, conversationId: "conv" },
            method: "serviceRequest",
            parentDeadline: t0 + captureMs,
            signal: holder.signal,
            check: async () => {},
            dispose,
          },
          {
            codec,
            lanes,
            effective: async () => ({
              engine: {
                kind: "device-local",
                descriptor,
                protocol,
                budget: new CodecSinkBudget(),
                timeoutMs: captureMs,
                args: {
                  h: { id: route.instanceId },
                  name: "demo.echo",
                  body: new Uint8Array([1]),
                  timeoutMs: requestMs,
                },
                gateway: {
                  ...route,
                  current: async () => route,
                  answerMarginMs,
                  queuedAt,
                  now: () => queuedAt + (performance.now() - t0),
                  requestId: () => "r1",
                  send,
                },
              },
            }),
          },
        ),
      ).then(
        (outcome) => ({ outcome }),
        () => ({ rejected: true }),
      );
      try {
        await vi.advanceTimersByTimeAsync(0);
        expect(performance.now() - t0).toBe(1_000);
        expect(quota.admission.size).toBe(1);
        expect(quota.admission.reserved("stream")).toBe(1);
        await vi.advanceTimersByTimeAsync(3_000);
        expect(quota.admission.size).toBe(1);
        expect(calls.mock.calls.some(([method]) => method === "invoke")).toBe(false);
        release.resolve();
        await expect(first).resolves.toBe("busy");
        await Promise.race([entered.promise, pending]);
        expect(performance.now() - t0).toBe(4_000);
        expect(quota.admission.size).toBe(0);
        expect(quota.admission.reserved("stream")).toBe(1);
        expect(codec.referenceCount).toBe(1);
        expect(codec.deadline).toBe(t0 + callerMs);
        const rpc = calls.mock.calls.find(([method]) => method === "invoke")?.[2];
        if (scenario === "caller cap") {
          expect(rpc?.lease?.hardMs).toBe(11_000);
          expect(rpc?.timeoutMs).toBe(11_000);
          await vi.advanceTimersByTimeAsync(10_999);
          expect(codec.signal.aborted).toBe(false);
          await vi.advanceTimersByTimeAsync(1);
          expect(codec.signal.reason).toMatchObject({ code: "deadline" });
          await expect(pending).resolves.toEqual({ rejected: true });
          expect(send).not.toHaveBeenCalled();
        } else if (scenario === "queue time") {
          expect(rpc?.lease?.hardMs).toBe(117_000);
          expect(rpc?.timeoutMs).toBe(60_000);
          resume.resolve();
          await expect(pending).resolves.toEqual({
            outcome: { method: "serviceRequest", ok: true, value: new Uint8Array([111, 107]) },
          });
          expect(send).toHaveBeenCalledOnce();
        } else {
          expect(codec.signal.aborted).toBe(false);
          expect(dispose).not.toHaveBeenCalled();
          expect(childSignal.aborted).toBe(false);
          holder.abort();
          await expect(pending).resolves.toEqual({ rejected: true });
          // Try the real child callback with its original ticket after the binding is gone.
          await expect(step()).rejects.toMatchObject({ code: "refused" });
          expect(childSignal.aborted).toBe(true);
          expect(quota.admission.reserved("stream")).toBe(1);
          expect(dispose).toHaveBeenCalledOnce();
          expect(codec.referenceCount).toBe(0);
          expect(send).not.toHaveBeenCalled();
        }
        // Acknowledge cancellation before checking that the stream slot was returned.
        resume.resolve();
        await vi.advanceTimersByTimeAsync(0);
        expect(dispose).toHaveBeenCalledOnce();
        expect(codec.referenceCount).toBe(0);
        expect(quota.admission.reserved("stream")).toBe(0);
        expect(quota.admission.size).toBe(0);
      } finally {
        release.resolve();
        resume.resolve();
        holder.abort();
        await Promise.allSettled([first, pending]);
        codec.close();
      }
    },
  );
});

it("leases a leased codec method from its ready lane up to the caller's deadline (3.2e)", async () => {
  vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
  const lanes = supervisor();
  await lanes.register();
  const beforeReady = gate();
  const starting = gate();
  beforeInitialize = (orgId) => {
    if (orgId !== "fetch-org") return;
    starting.resolve();
    return beforeReady.promise;
  };
  const calls = vi.spyOn(IsolatedRpcPeer.prototype, "call");
  // a WebFetch call with 300 s left: the lane start has its 10 s budget, then the method limit
  // (600 s) runs from the ready lane, capped by the caller's deadline
  const codec = new CodecInvocation(
    { invocation: "fetch", mode: "org", orgId: "fetch-org", role: "api", revision: "revision-a" },
    {
      parentDeadline: performance.now() + 300_000,
      maxTimeoutMs: 600_000,
      maxReferences: 1,
      laneStartBudgetMs: LANE_COLD_START_BUDGET_MS,
    },
  );
  const pending = codec
    .run(() =>
      lanes.invoke("run", ["page"], {
        ...org("fetch-org"),
        codec,
        deadline: codec.deadline,
        work: "stream",
        lease: { hardMs: LANE_COLD_START_BUDGET_MS + 600_000 },
      }),
    )
    .finally(() => codec.close());
  await starting.promise;
  await vi.advanceTimersByTimeAsync(250);
  beforeReady.resolve();
  await expect(pending).resolves.toBe("page");
  const options = calls.mock.calls.find(([method]) => method === "invoke")?.[2];
  // unary terms renewed by the kernel; the hard limit is what the caller has left after the start
  expect(options?.timeoutMs).toBeLessThanOrEqual(60_000);
  expect(options?.lease?.hardMs).toBe(300_000 - 250);
});

it("ends an in-flight leased call when its org's lanes are revoked, not at its deadline (3.2e)", async () => {
  const lanes = supervisor();
  await lanes.register();
  const entered = gate();
  const never = gate();
  handleInvocation = async (_method, payload) => {
    const { args } = payload as Request;
    if (args[0] === "slow") {
      entered.resolve();
      await never.promise;
    }
    return args[0];
  };
  const pending = lanes
    .invoke("run", ["slow"], { ...org("revoked"), work: "stream", lease: { hardMs: 600_000 } })
    .catch((error: unknown) => error);
  await entered.promise;
  lanes.revokeOrg("revoked");
  expect(await pending).toBeInstanceOf(Error);
  never.resolve();
});

it("dispatches a queued codec with only its remaining budget and drops an expired waiter", async () => {
  vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
  const lanes = supervisor(
    new IsolatedExtensionQuota(() => ({
      ...STANDARD_CAPACITY,
      callsPerLane: 1,
      maxLanesPerGroup: 1,
    })),
  );
  await lanes.register();
  const busy = gate();
  const entered = gate();
  handleInvocation = async (_method, payload) => {
    const { args } = payload as Request;
    if (args[0] === "busy") {
      entered.resolve();
      await busy.promise;
    }
    return args[0];
  };
  const first = lanes.invoke("run", ["busy"], org("one"));
  await entered.promise;
  const calls = vi.spyOn(IsolatedRpcPeer.prototype, "call");
  const enqueue = (id: string, maxTimeoutMs: number) => {
    const codec = new CodecInvocation(
      { invocation: id, mode: "org", orgId: "one", role: "api", revision: "revision-a" },
      { parentDeadline: performance.now() + maxTimeoutMs, maxTimeoutMs, maxReferences: 0 },
    );
    return codec
      .run(() =>
        lanes.invoke("run", [id], {
          ...org("one"),
          codec,
          deadline: codec.deadline,
        }),
      )
      .finally(() => codec.close());
  };
  const expires = enqueue("expires", 25).catch((error: unknown) => error);
  const next = enqueue("resumes", 100);
  await vi.advanceTimersByTimeAsync(40);
  expect(await expires).toMatchObject({ code: "deadline" });
  expect(calls.mock.calls.some(([method]) => method === "invoke")).toBe(false);
  busy.resolve();
  await expect(first).resolves.toBe("busy");
  await expect(next).resolves.toBe("resumes");
  const sent = calls.mock.calls.filter(([method]) => method === "invoke");
  expect(sent).toHaveLength(1);
  expect(sent[0]?.[2]?.timeoutMs).toBe(60);
});

it("keeps a flood of anonymous sign-in calls from filling the deployment's service principal", async () => {
  const quota = new IsolatedExtensionQuota(() => ({
    ...STANDARD_CAPACITY,
    callsPerLane: 1,
    maxLanesPerGroup: 1,
    maxQueuedPerPrincipal: 2,
  }));
  const lanes = supervisor(quota);
  await lanes.register();
  const entered = gate();
  const release = gate();
  handleInvocation = async (_method, payload) => {
    const [name] = (payload as Request).args as [string];
    if (name === "held") {
      entered.resolve();
      await release.promise;
    }
    return name;
  };
  // identity-source start and callback (revision.ts): deployment calls with the sign-in identity
  const signIn: Invocation = { mode: "deployment", role: "api", admission: { signIn: true } };
  // a push provider's deployment call: no identity, the deployment's service principal
  const service: Invocation = { mode: "deployment", role: "api" };
  const held = lanes.invoke("run", ["held"], signIn);
  await entered.promise;
  const queued = [lanes.invoke("run", ["q1"], signIn), lanes.invoke("run", ["q2"], signIn)];
  try {
    // the sign-in principal is full: one more anonymous start is refused with queue_full
    await expect(lanes.invoke("run", ["over"], signIn)).rejects.toMatchObject({
      code: "overloaded",
      reason: "queue_full",
    });
    // the service principal still queues and runs once the lane frees
    const push = lanes.invoke("run", ["push"], service);
    // an org's own calls (a counter source's) never shared the deployment queue
    const counter = lanes.invoke("run", ["counter"], org("a"));
    release.resolve();
    await expect(push).resolves.toBe("push");
    await expect(counter).resolves.toBe("counter");
    await expect(Promise.all(queued)).resolves.toEqual(["q1", "q2"]);
  } finally {
    release.resolve();
    await Promise.allSettled([held, ...queued]);
  }
});

it("preserves provider and search flags through fair queue admission", async () => {
  const quota = new IsolatedExtensionQuota(() => ({
    ...STANDARD_CAPACITY,
    callsPerLane: 1,
    maxLanesPerGroup: 1,
    maxQueuedPerPrincipal: 1,
  }));
  const broker = vi.fn<BrokerCall>(async () => "broker result");
  const lanes = supervisor(quota, "revision-a", undefined, broker);
  await lanes.register();
  const entered = gate();
  const release = gate();
  handleInvocation = async (_method, payload) => {
    const { args, invocation } = payload as Request;
    if (args[0] === "held") {
      entered.resolve();
      await release.promise;
      return "held";
    }
    const child = created.find((lane) => lane.org === "a");
    if (!child) throw new Error("Expected an org lane");
    return child.peer.call("broker.log.warn", { invocation, args: ["private"] });
  };

  const first = lanes.invoke("run", ["held"], org("a"));
  await entered.promise;
  const queued = lanes.invoke("run", [], { ...org("a"), providerProbe: true, privateSearch: true });
  try {
    await expect(lanes.invoke("run", [], org("a"))).rejects.toMatchObject({ code: "overloaded" });
    expect(broker).not.toHaveBeenCalled();
    release.resolve();
    await expect(queued).resolves.toBe("broker result");
    expect(broker.mock.calls).toHaveLength(1);
    expect(broker.mock.calls[0]?.[2]).toMatchObject({ providerProbe: true, privateSearch: true });
  } finally {
    release.resolve();
    await Promise.allSettled([first, queued]);
  }
});

it("uses the live lane scope for codec references and refuses a child-supplied scope", async () => {
  const lanes = supervisor(
    undefined,
    "revision-a",
    undefined,
    async (_method, args, bound, scope, requester) => {
      expect(scope.aborted).toBe(false);
      expect(requester).toMatchObject({
        mode: "org",
        role: "api",
        orgId: "one",
        revision: "revision-a",
      });
      if (!requester || !bound.codec) throw new Error("Expected a live codec");
      return args[0] === "handle"
        ? bound.codec.resolveHandle(String(args[1]), requester)
        : bound.codec.resolveCallback(String(args[1]), requester);
    },
  );
  await lanes.register();
  const first = gate();
  const second = gate();
  let issued: readonly unknown[] = [];
  handleInvocation = async (_method, payload) => {
    const { invocation, args } = payload as Request;
    const lane = created.at(-1)?.peer;
    if (!lane) throw new Error("Expected a lane");
    if (invocation === "first") {
      issued = args;
      first.resolve();
      await second.promise;
      const [handle, callback] = issued;
      await expect(
        lane.call("broker.test", {
          invocation,
          args: ["handle", handle],
          orgId: "forged",
        }),
      ).rejects.toMatchObject({ code: "refused" });
      return [
        await lane.call("broker.test", { invocation, args: ["handle", handle] }),
        await lane.call("broker.test", { invocation, args: ["callback", callback] }),
      ];
    }
    try {
      return [
        await lane.call("broker.test", { invocation, args: ["handle", issued[0]] }),
        await lane.call("broker.test", { invocation, args: ["callback", issued[1]] }),
      ];
    } finally {
      second.resolve();
    }
  };
  const invoke = (name: string) => {
    const codec = new CodecInvocation(
      { invocation: name, mode: "org", orgId: "one", role: "api", revision: "revision-a" },
      { parentDeadline: performance.now() + 2_000, maxTimeoutMs: 2_000, maxReferences: 2 },
    );
    return codec
      .run(() =>
        lanes.invoke("run", () => [codec.issueHandle("resource"), codec.issueCallback("handler")], {
          ...org("one"),
          codec,
          deadline: codec.deadline,
        }),
      )
      .finally(() => codec.close());
  };
  const owner = invoke("first");
  await first.promise;
  await expect(invoke("second")).resolves.toEqual([null, null]);
  await expect(owner).resolves.toEqual(["resource", "handler"]);
  expect(created.filter(({ scope }) => scope === "org")).toHaveLength(1);
});

it("passes the same codec deadline through config prepare and the final invoke", async () => {
  vi.useFakeTimers({ toFake: ["performance"] });
  const calls = vi.spyOn(IsolatedRpcPeer.prototype, "call");
  const lanes = supervisor();
  await lanes.register();
  beforeInitialize = (orgId) => {
    if (orgId === "budget") vi.advanceTimersByTime(30);
    return undefined;
  };
  handleConfig = () => {
    vi.advanceTimersByTime(70);
    return null;
  };
  await expect(
    lanes.invoke("run", ["ok"], {
      ...org("budget"),
      deadline: performance.now() + 200,
    }),
  ).resolves.toBe("ok");
  const timeout = (method: string) =>
    calls.mock.calls.find(([name]) => name === method)?.[2]?.timeoutMs;
  expect(timeout("config.prepare")).toBe(170);
  expect(timeout("invoke")).toBe(100);
});

it("never emits an invoke when config prepare completes after the codec deadline", async () => {
  vi.useFakeTimers({ toFake: ["performance"] });
  const calls = vi.spyOn(IsolatedRpcPeer.prototype, "call");
  const lanes = supervisor();
  await lanes.register();
  handleConfig = () => {
    vi.advanceTimersByTime(50);
    return null;
  };
  await expect(
    lanes.invoke("run", ["late"], {
      ...org("budget"),
      deadline: performance.now() + 50,
    }),
  ).rejects.toMatchObject({ code: "deadline" });
  expect(calls.mock.calls.some(([name]) => name === "config.prepare")).toBe(true);
  expect(calls.mock.calls.some(([name]) => name === "invoke")).toBe(false);
});

it("never prepares a deployment config snapshot for the public-only codec callbacks", async () => {
  const lanes = supervisor();
  await lanes.register();
  const calls = vi.spyOn(IsolatedRpcPeer.prototype, "call");
  for (const method of ["push-provider.apps", "push-provider.send", "trigger-source.subjectLink"]) {
    await expect(
      lanes.invoke(method, ["public"], {
        ...org("public-org"),
        config: { secret: "private" },
      }),
    ).resolves.toBe("public");
  }
  expect(calls.mock.calls.some(([name]) => name === "config.prepare")).toBe(false);
  for (const [name, payload] of calls.mock.calls.filter(([name]) => name === "invoke")) {
    expect(name).toBe("invoke");
    expect(childInvokeSchema.safeParse(payload).success).toBe(true);
    expect(payload).not.toHaveProperty("configVersion");
    expect(JSON.stringify(payload)).not.toContain("private");
  }
});

it("records a masked RPC error code while preserving the caller's deadline error", async () => {
  vi.useFakeTimers({ toFake: ["performance"] });
  const onMaskedInvokeError = vi.fn();
  const lanes = supervisor(undefined, undefined, undefined, undefined, undefined, {
    onMaskedInvokeError,
  });
  await lanes.register();
  handleInvocation = (_method, payload) => {
    if ((payload as Request).args[0] === "late") vi.advanceTimersByTime(50);
    throw new IsolatedRpcError("refused");
  };

  await expect(
    lanes.invoke("run", ["prompt"], { ...org("budget"), deadline: performance.now() + 50 }),
  ).rejects.toMatchObject({ code: "refused" });
  expect(onMaskedInvokeError).not.toHaveBeenCalled();

  await expect(
    lanes.invoke("run", ["late"], { ...org("budget"), deadline: performance.now() + 50 }),
  ).rejects.toMatchObject({ code: "deadline" });
  expect(onMaskedInvokeError).toHaveBeenCalledExactlyOnceWith("refused");
});

describe("a cold lane start does not spend the codec's method limit (#1519)", () => {
  const METHOD_MS = 2_000;
  let sequence = 0;

  /**
   * A codec call that follows the caller. `preLane`: as revision.ts builds it, the method limit
   * starts at the lane and the time before it has the lane start budget; otherwise the limit
   * starts at construction.
   */
  function codecCall(
    lanes: IsolatedLanes,
    orgId: string,
    args: unknown[],
    signal?: AbortSignal,
    preLane = false,
  ): Promise<unknown> {
    const codec = new CodecInvocation(
      {
        invocation: `cold-${++sequence}`,
        mode: "org",
        orgId,
        role: "api",
        revision: "revision-a",
      },
      {
        parentDeadline: performance.now() + CODEC_RPC_CEILING_MS,
        maxTimeoutMs: METHOD_MS,
        maxReferences: 0,
        ...(preLane && { laneStartBudgetMs: LANE_COLD_START_BUDGET_MS }),
        ...(signal && { signal }),
      },
    );
    return codec
      .run(() => lanes.invoke("run", args, { ...org(orgId, "api", signal), codec }))
      .then((value) => {
        codec.complete();
        return value;
      })
      .finally(() => codec.close());
  }

  /** Holds the lane of `orgId` in initialize until released. */
  function slowStart(orgId: string) {
    const starting = gate();
    const ready = gate();
    beforeInitialize = (initOrg) => {
      if (initOrg !== orgId) return;
      starting.resolve();
      return ready.promise;
    };
    return { starting: starting.promise, release: ready.resolve };
  }

  // The lane's own initialize timeout (maxQueueWaitMs) stays above the cold start budget here.
  const patientQuota = () =>
    new IsolatedExtensionQuota(() => ({ ...STANDARD_CAPACITY, maxQueueWaitMs: 30_000 }));

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
  });

  it("completes a call whose lane takes longer than its method limit to start", async () => {
    const lanes = supervisor();
    await lanes.register();
    const lane = slowStart("cold");
    const calls = vi.spyOn(IsolatedRpcPeer.prototype, "call");
    const pending = codecCall(lanes, "cold", ["answer"]);
    await lane.starting;
    await vi.advanceTimersByTimeAsync(3_000);
    lane.release();
    await expect(pending).resolves.toBe("answer");
    // The extension still gets only its method limit, counted from the ready lane.
    const timeoutMs = calls.mock.calls.find(([method]) => method === "invoke")?.[2]?.timeoutMs;
    expect(timeoutMs).toBe(METHOD_MS);
  });

  it("still ends a handler slower than its method limit once the lane is ready", async () => {
    const lanes = supervisor();
    await lanes.register();
    const lane = slowStart("cold");
    const entered = gate();
    handleInvocation = (_method, _payload, signal) =>
      new Promise((_resolve, reject) => {
        entered.resolve();
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    const pending = codecCall(lanes, "cold", ["slow"]).catch((error: unknown) => error);
    await lane.starting;
    await vi.advanceTimersByTimeAsync(3_000);
    lane.release();
    await entered.promise;
    await vi.advanceTimersByTimeAsync(METHOD_MS);
    const error = await pending;
    expect(error).toMatchObject({ code: "deadline" });
    expect(error).not.toBeInstanceOf(IsolatedLaneColdStart);
  });

  it("fails with a cold start error when the guard keeps refusing launches past the budget", async () => {
    const lanes = supervisor(patientQuota());
    await lanes.register();
    vi.mocked(startExtensionSandbox).mockRejectedValue(
      new ExtensionSandboxCapacityError(
        "The extension Engine guard is at its limit of 2 concurrent launches",
        "launches",
      ),
    );
    const pending = codecCall(lanes, "starved", ["never sent"]).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(LANE_COLD_START_BUDGET_MS);
    const error = await pending;
    expect(error).toBeInstanceOf(IsolatedLaneColdStart);
    expect(error).toMatchObject({ code: "deadline", reason: "lane_cold_start" });
  });

  it("fails with a cold start error once the lane start exceeds its budget", async () => {
    const lanes = supervisor(patientQuota());
    await lanes.register();
    const lane = slowStart("cold");
    const calls = vi.spyOn(IsolatedRpcPeer.prototype, "call");
    const pending = codecCall(lanes, "cold", ["never sent"]).catch((error: unknown) => error);
    await lane.starting;
    await vi.advanceTimersByTimeAsync(LANE_COLD_START_BUDGET_MS - 1);
    let settled = false;
    void pending.then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const error = await pending;
    expect(error).toBeInstanceOf(IsolatedLaneColdStart);
    expect(error).toMatchObject({ code: "deadline", reason: "lane_cold_start" });
    lane.release();
    expect(calls.mock.calls.some(([method]) => method === "invoke")).toBe(false);
  });

  it("rejects at once when the caller aborts during the cold wait", async () => {
    const lanes = supervisor();
    await lanes.register();
    const lane = slowStart("cold");
    const caller = new AbortController();
    let settled = false;
    const pending = codecCall(lanes, "cold", ["never sent"], caller.signal)
      .catch((error: unknown) => error)
      .finally(() => {
        settled = true;
      });
    await lane.starting;
    // Past the method limit, well before the cold start budget.
    await vi.advanceTimersByTimeAsync(3_000);
    expect(settled).toBe(false);
    caller.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(true);
    expect(await pending).toMatchObject({ code: "cancelled" });
    // The caller's abort ends its wait, not the lane start: the lane comes up, and the next call
    // is served by that same lane
    lane.release();
    await expect(codecCall(lanes, "cold", ["next"])).resolves.toBe("next");
    expect(created.filter(({ org }) => org === "cold")).toHaveLength(1);
  });

  /** One serving lane per replica: a second org's call waits in admission for the process slot. */
  const oneLane = () =>
    new IsolatedExtensionQuota(() => ({ ...STANDARD_CAPACITY, servingLanes: 1 }));

  /** Another org's call holds the only lane until released. */
  async function busyLane(lanes: IsolatedLanes) {
    const held = gate();
    const entered = gate();
    handleInvocation = (_method, payload) => {
      const [arg] = (payload as Request).args;
      if (arg !== "hold") return arg;
      entered.resolve();
      return held.promise.then(() => "held");
    };
    const holding = lanes.invoke("run", ["hold"], org("busy"));
    await entered.promise;
    return { holding, release: held.resolve };
  }

  it("answers a call that waits in admission longer than its method limit (preLane)", async () => {
    const lanes = supervisor(oneLane());
    await lanes.register();
    const busy = await busyLane(lanes);
    const calls = vi.spyOn(IsolatedRpcPeer.prototype, "call");
    const pending = codecCall(lanes, "cold", ["answer"], undefined, true);
    // No process slot for a lane of this org: the call waits in admission, before any lane.
    await vi.advanceTimersByTimeAsync(METHOD_MS + 1);
    busy.release();
    await expect(busy.holding).resolves.toBe("held");
    await expect(pending).resolves.toBe("answer");
    // The extension gets its method limit from the ready lane, nothing banked from the wait.
    const timeoutMs = calls.mock.calls.findLast(([method]) => method === "invoke")?.[2]?.timeoutMs;
    expect(timeoutMs).toBe(METHOD_MS);
  });

  it("ends an admission wait at the lane start budget with a cold start error (preLane)", async () => {
    const lanes = supervisor(
      new IsolatedExtensionQuota(() => ({
        ...STANDARD_CAPACITY,
        servingLanes: 1,
        maxQueueWaitMs: 30_000,
      })),
    );
    await lanes.register();
    const busy = await busyLane(lanes);
    let settled = false;
    const pending = codecCall(lanes, "cold", ["never sent"], undefined, true)
      .catch((error: unknown) => error)
      .finally(() => {
        settled = true;
      });
    await vi.advanceTimersByTimeAsync(LANE_COLD_START_BUDGET_MS - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const error = await pending;
    expect(error).toBeInstanceOf(IsolatedLaneColdStart);
    expect(error).toMatchObject({ code: "deadline", reason: "lane_cold_start" });
    busy.release();
    await expect(busy.holding).resolves.toBe("held");
  });

  it("keeps the admission wait inside the method limit for a codec built without preLane", async () => {
    const lanes = supervisor(oneLane());
    await lanes.register();
    const busy = await busyLane(lanes);
    const pending = codecCall(lanes, "cold", ["late"]).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(METHOD_MS + 1);
    const error = await pending;
    expect(error).toMatchObject({ code: "deadline" });
    expect(error).not.toBeInstanceOf(IsolatedLaneColdStart);
    busy.release();
    await expect(busy.holding).resolves.toBe("held");
  });

  it("shares one lane start among concurrent cold calls of the same org", async () => {
    const lanes = supervisor();
    await lanes.register();
    const lane = slowStart("cold");
    const pending = Promise.all(
      Array.from({ length: 5 }, (_, index) => codecCall(lanes, "cold", [index])),
    );
    await lane.starting;
    await vi.advanceTimersByTimeAsync(3_000);
    expect(created.filter(({ org }) => org === "cold")).toHaveLength(1);
    lane.release();
    await expect(pending).resolves.toEqual([0, 1, 2, 3, 4]);
    expect(created.filter(({ org }) => org === "cold")).toHaveLength(1);
  });
});

describe("the node budget and launch priority (plan task 3.1b)", () => {
  it("asks the guard for demand on work and prewarm on warm-ups, with the lane's class", async () => {
    expect(
      (["demand", "pressure", "crash", "registration", "setup_check"] as const).map(launchPriority),
    ).toEqual(["demand", "demand", "demand", "demand", "demand"]);
    expect((["prewarm", "cutover"] as const).map(launchPriority)).toEqual(["prewarm", "prewarm"]);
    vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
    const lanes = supervisor(undefined, undefined, undefined, undefined, undefined, {
      demand: {
        configuredFloor: () => 0,
        report: vi.fn(),
        forget: vi.fn(),
        authorize: vi.fn(async () => true),
      },
    });
    await lanes.register();
    vi.mocked(startExtensionSandbox).mockClear();
    const warm = lanes.prewarm(
      [{ mode: "org", orgId: "a", count: 1 }],
      new AbortController().signal,
      "prewarm",
    );
    await vi.advanceTimersByTimeAsync(1);
    await expect(warm).resolves.toBe(true);
    await lanes.invoke("run", ["b"], org("b"));
    expect(
      vi.mocked(startExtensionSandbox).mock.calls.map(([o]) => [o.laneClass, o.priority]),
    ).toEqual([
      ["standard", "prewarm"],
      ["standard", "demand"],
    ]);
  });

  it("starts a group's first lane on a full node but grows and prewarms only with room", async () => {
    vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
    let room = false;
    const quota = new IsolatedExtensionQuota(() => ({
      ...STANDARD_CAPACITY,
      servingLanes: 2,
      maxLanesPerGroup: 2,
      callsPerLane: 2,
    }));
    const lanes = supervisor(quota, undefined, undefined, undefined, undefined, {
      nodeBudget: {
        admits: (laneClass) => laneClass === "standard" && room,
        refresh: async () => {},
      },
      demand: {
        configuredFloor: () => 0,
        report: vi.fn(),
        forget: vi.fn(),
        authorize: vi.fn(async () => true),
      },
    });
    await lanes.register();
    // the guard decides a first lane: the reading does not block it
    await lanes.invoke("run", ["first"], org("a"));
    expect(created.filter(({ scope }) => scope === "org")).toHaveLength(1);
    // a busy group would grow, but the node has no room: the calls queue on the lane it has
    const started = gate();
    const release = gate();
    let count = 0;
    handleInvocation = async () => {
      if (++count === 2) started.resolve();
      await release.promise;
    };
    const active = Promise.all([
      lanes.invoke("run", [], org("a")),
      lanes.invoke("run", [], org("a")),
    ]);
    try {
      await started.promise;
      await vi.advanceTimersByTimeAsync(1_000);
      expect(created.filter(({ scope }) => scope === "org")).toHaveLength(1);
    } finally {
      release.resolve();
      await active;
    }
    // a prewarm is a warm-up start: it waits for room too
    const warm = lanes.prewarm(
      [{ mode: "org", orgId: "b", count: 1 }],
      new AbortController().signal,
      "prewarm",
    );
    await vi.advanceTimersByTimeAsync(1);
    expect(created.filter(({ org: id }) => id === "b")).toHaveLength(0);
    room = true;
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(warm).resolves.toBe(true);
    expect(created.filter(({ org: id }) => id === "b")).toHaveLength(1);
  });

  it("holds every start for a second after the guard refuses one for the node's budget (M4)", async () => {
    vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
    const refresh = vi.fn(async () => {});
    const lanes = supervisor(undefined, undefined, undefined, undefined, undefined, {
      nodeBudget: { admits: () => true, refresh },
    });
    await lanes.register();
    const start = vi.mocked(startExtensionSandbox);
    start.mockClear();
    start.mockImplementation(async () => {
      throw new ExtensionSandboxCapacityError("Extension sandbox memory budget reached", "budget");
    });
    // new calls keep arriving for a group with no lane; the guard keeps refusing its first lane
    // for the node's budget, which each refused call is told
    const calls: Promise<unknown>[] = [];
    for (let i = 0; i < 50; i++) {
      calls.push(lanes.invoke("run", ["a"], org("a")).catch((error: unknown) => error));
      await vi.advanceTimersByTimeAsync(100);
    }
    // at most one start per recheck interval (5 s: about 5), not one per call or start token
    expect(start.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(start.mock.calls.length).toBeLessThanOrEqual(6);
    expect(refresh).toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60_000);
    await Promise.all(calls);
  });
});

describe("request bus subscriptions on a lane (#1519 P3.2)", () => {
  /** A kernel bus whose listeners the test counts; the broker binds them as the real one does. */
  function busBroker() {
    const listeners = new Set<(data: unknown) => void>();
    const broker: BrokerCall = async (method, args, invocation, signal) => {
      const requestBus = invocation.requestBus;
      if (!requestBus) throw new IsolatedRpcError("refused");
      if (method === "broker.bus.subscribe")
        return requestBus.subscribe(invocation, async (deliver) => {
          listeners.add(deliver);
          return async () => {
            listeners.delete(deliver);
          };
        });
      if (method === "broker.bus.next") return requestBus.next(invocation, signal);
      if (method === "broker.bus.unsubscribe")
        return requestBus.unsubscribe(invocation, String(args[0])).then(() => null);
      return null;
    };
    return { broker, listeners };
  }

  /** The child subscribes in its call, then holds the call open until the kernel ends it. */
  function holdSubscribed(subscribed: () => void) {
    handleInvocation = async (_method, payload, signal) => {
      const { invocation } = payload as Request;
      const lane = created.at(-1);
      if (!lane) throw new Error("Expected a serving lane");
      await lane.peer.call("broker.bus.subscribe", { invocation, args: ["board"] });
      subscribed();
      await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
      return "ended";
    };
  }

  it("binds each call to its lane's subscriptions and ends them with the call", async () => {
    const { broker, listeners } = busBroker();
    const lanes = supervisor(undefined, undefined, undefined, broker);
    await lanes.register();
    handleInvocation = async (_method, payload) => {
      const { invocation } = payload as Request;
      const lane = created.at(-1);
      if (!lane) throw new Error("Expected a serving lane");
      await lane.peer.call("broker.bus.subscribe", { invocation, args: ["board"] });
      return listeners.size;
    };
    await expect(lanes.invoke("run", [], org("a"))).resolves.toBe(1);
    // the call settled: its cleanup ended the subscription
    await vi.waitFor(() => expect(listeners.size).toBe(0));
  });

  it("ends a held call's subscriptions when its org is revoked and the lane stops", async () => {
    const { broker, listeners } = busBroker();
    const lanes = supervisor(undefined, undefined, undefined, broker);
    await lanes.register();
    const subscribed = gate();
    holdSubscribed(subscribed.resolve);
    const held = lanes.invoke("run", [], org("a")).catch((error: unknown) => error);
    await subscribed.promise;
    expect(listeners.size).toBe(1);
    lanes.revokeOrg("a");
    await vi.waitFor(() => expect(listeners.size).toBe(0));
    expect(await held).toBeInstanceOf(Error);
  });

  it("ends a held call's subscriptions when its caller goes away", async () => {
    const { broker, listeners } = busBroker();
    const lanes = supervisor(undefined, undefined, undefined, broker);
    await lanes.register();
    const subscribed = gate();
    holdSubscribed(subscribed.resolve);
    const client = new AbortController();
    const held = lanes.invoke("run", [], org("a", "api", client.signal)).catch((e: unknown) => e);
    await subscribed.promise;
    client.abort();
    await vi.waitFor(() => expect(listeners.size).toBe(0));
    expect(await held).toMatchObject({ code: "cancelled" });
  });

  it("ends every subscription when the lane's sandbox exits", async () => {
    const { broker, listeners } = busBroker();
    const lanes = supervisor(undefined, undefined, undefined, broker);
    await lanes.register();
    const subscribed = gate();
    holdSubscribed(subscribed.resolve);
    const held = lanes.invoke("run", [], org("a")).catch((error: unknown) => error);
    await subscribed.promise;
    created.find((lane) => lane.org === "a")?.peer.close();
    await vi.waitFor(() => expect(listeners.size).toBe(0));
    expect(await held).toBeInstanceOf(Error);
  });

  it("lets a call wait for its next event beside 32 busy callbacks", async () => {
    const entered = gate();
    const release = gate();
    let busy = 0;
    const { broker: busCalls } = busBroker();
    const quota = new IsolatedExtensionQuota(() => ({
      ...STANDARD_CAPACITY,
      callsPerLane: 32,
    }));
    const lanes = supervisor(quota, "revision-a", vi.fn(), async (method, ...rest) => {
      if (method.startsWith("broker.bus.")) return busCalls(method, ...rest);
      if (++busy === 32) entered.resolve();
      await release.promise;
      return "accepted";
    });
    await lanes.register();
    handleInvocation = async (_method, payload) => {
      const { invocation, args: invokeArgs } = payload as Request;
      const [name] = invokeArgs as [string];
      const lane = created.find((entry) => entry.invoked.includes(name));
      if (!lane) throw new Error("Expected a serving lane");
      const call = (method: string, args: unknown[] = []) =>
        lane.peer.call(method, { invocation, args });
      // Four principals each hold their 8 permits (#1519): together the extension's 32.
      const pending = Array.from({ length: 8 }, () => call("broker.scope"));
      if (name !== "p0") {
        await Promise.allSettled(pending);
        return null;
      }
      const id = await call("broker.bus.subscribe", ["board"]);
      let next: Promise<unknown>;
      try {
        await entered.promise;
        // the serving callback allowance is spent; the wait is counted apart and admitted
        next = call("broker.bus.next");
        await expect(call("broker.scope")).rejects.toMatchObject({ code: "overloaded" });
      } finally {
        release.resolve();
        await Promise.allSettled(pending);
      }
      // the wait was still pending: its subscription's end answers it
      await call("broker.bus.unsubscribe", [id]);
      return next;
    };
    await expect(
      Promise.all(
        ["p0", "p1", "p2", "p3"].map((name) =>
          lanes.invoke("run", [name], { ...org("a"), admission: { accountId: name } }),
        ),
      ),
    ).resolves.toEqual([null, null, null, null]);
  });
});

describe("a failed call's child error message (warn log only)", () => {
  it("reports it sanitized beside the closed error the caller gets, never for an identity source", async () => {
    const onHandlerFailed = vi.fn();
    const lanes = supervisor(undefined, undefined, undefined, undefined, undefined, {
      onHandlerFailed,
    });
    await lanes.register();
    handleInvocation = () => {
      throw new Error("lookup failed for key sk-live-1\n    at handler (index.js:1:1)");
    };
    const error = await lanes.invoke("tool:lookup", [], org("a")).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: "failed", message: "Isolated RPC handler failed" });
    expect(JSON.stringify(error)).not.toContain("lookup failed");
    expect(onHandlerFailed).toHaveBeenCalledExactlyOnceWith({
      callback: "tool",
      invocation: expect.objectContaining({ mode: "org", orgId: "a", id: expect.any(String) }),
      message: "lookup failed for key sk-live-1",
    });
    // an identity source's callbacks are never reported (#1815, #1821)
    onHandlerFailed.mockClear();
    await expect(lanes.invoke("identity-source.callback", [], org("a"))).rejects.toMatchObject({
      code: "failed",
    });
    // a typed refusal carries no child text
    handleInvocation = () => {
      throw new IsolatedRpcError("refused");
    };
    await expect(lanes.invoke("tool:lookup", [], org("a"))).rejects.toMatchObject({
      code: "refused",
    });
    expect(onHandlerFailed).not.toHaveBeenCalled();
  });

  /** A real broker whose `secrets.get` answers `value` for `api-key` (raw reads granted). */
  function secretBroker(value: string, logs: string[]) {
    return createIsolatedBroker({
      ctx: {
        log: createLogger("info", { write: (line) => logs.push(line) }),
        scopedSecrets: createScopedSecrets({
          namespace: "isolated-fixture",
          store: { get: async () => value, set: async () => {} },
          keys: new Set([`${SECRET_RAW_READ_KEY_PREFIX}api-key`]),
          authorize: async () => new AbortController().signal,
          refuse: () => {
            throw new Error("Not authorized");
          },
        }),
      } as unknown as KernelExtensionContext,
      revision: "fixture-sha256",
      plugin: "isolated-fixture",
      current: () => true,
      network: async () => false,
      effects: () => {
        throw new Error("Unexpected effect");
      },
      keys: () => {
        throw new Error("Unexpected effect keys");
      },
    });
  }

  it("redacts a raw secret the call read before its error carried it (M1)", async () => {
    const secret = "raw-secret-fixture-value";
    const logs: string[] = [];
    const broker = secretBroker(secret, logs);
    const reported: (string | undefined)[] = [];
    const lanes = supervisor(undefined, undefined, undefined, broker, undefined, {
      // as the revision wires it: the bound invocation through the broker's child log path
      onHandlerFailed: ({ invocation, message }) =>
        reported.push(broker.childLogText(invocation, message)),
    });
    await lanes.register();
    handleInvocation = async (_method, payload) => {
      const { invocation } = payload as Request;
      const lane = created.at(-1);
      if (!lane) throw new Error("Expected a serving lane");
      const read = (await lane.peer.call("broker.secrets.get", {
        invocation,
        args: ["a", "api-key"],
      })) as string;
      // what an extension that declares secretsRawRead might throw by accident
      throw new Error(`auth failed for ${read}`);
    };
    await expect(lanes.invoke("tool:lookup", [], org("a"))).rejects.toMatchObject({
      code: "failed",
    });
    expect(reported).toEqual(["[REDACTED]"]);
    expect(JSON.stringify([reported, logs])).not.toContain(secret);
  });

  it("drops the whole line once a call recorded too many sensitive values (M1)", async () => {
    const logs: string[] = [];
    const broker = secretBroker("x".repeat(5_000), logs);
    const reported: (string | undefined)[] = [];
    const lanes = supervisor(undefined, undefined, undefined, broker, undefined, {
      onHandlerFailed: ({ invocation, message }) =>
        reported.push(broker.childLogText(invocation, message)),
    });
    await lanes.register();
    handleInvocation = async (_method, payload) => {
      const { invocation } = payload as Request;
      const lane = created.at(-1);
      if (!lane) throw new Error("Expected a serving lane");
      // a value past the bound marks the whole call sensitive
      await lane.peer.call("broker.secrets.get", { invocation, args: ["a", "api-key"] });
      throw new Error("nothing secret in this text");
    };
    await expect(lanes.invoke("tool:lookup", [], org("a"))).rejects.toMatchObject({
      code: "failed",
    });
    expect(reported).toEqual(["[REDACTED]"]);
  });

  it("keeps one handler-failure line per org a window (L2)", async () => {
    vi.useFakeTimers({ toFake: ["performance"] });
    const logs: string[] = [];
    const broker = secretBroker("unused", logs);
    const scope = (orgId: string): Invocation => ({ mode: "org", orgId });
    const a = scope("org-a");
    expect(broker.childLogText(a, "first failure")).toBe("first failure");
    // a second failure waits for the window
    expect(broker.childLogText(scope("org-a"), "second failure")).toBeUndefined();
    // another org has its own window
    expect(broker.childLogText(scope("org-b"), "other org")).toBe("other org");
    vi.advanceTimersByTime(1_000);
    expect(broker.childLogText(scope("org-a"), "later failure")).toBe("later failure");
    // control characters never reach the line
    vi.advanceTimersByTime(1_000);
    expect(broker.childLogText(scope("org-a"), "tab\there")).toBe("tab here");
  });

  it("writes a handler-failure warn while the extension's own log window is spent (L2)", async () => {
    vi.useFakeTimers({ toFake: ["performance"] });
    const logs: string[] = [];
    const broker = secretBroker("unused", logs);
    const a: Invocation = { mode: "org", orgId: "org-a" };
    const signal = new AbortController().signal;
    // the extension fills its own window: the first line is written, the rest wait
    for (let i = 0; i < 5; i++) await broker("broker.log.warn", [`flood ${i}`], a, signal);
    const written = () => logs.map((line) => JSON.parse(line).extensionMessage);
    expect(written()).toEqual(["flood 0"]);
    // the kernel's failure report keeps its own window in the same second
    expect(broker.childLogText(a, "handler failure")).toBe("handler failure");
    // and a failure does not spend the extension's window either
    vi.advanceTimersByTime(1_000);
    expect(broker.childLogText(a, "another failure")).toBe("another failure");
    await broker("broker.log.warn", ["after the window"], a, signal);
    expect(written()).toEqual(["flood 0", "after the window"]);
  });
});

it("invalidates an opening seed when the second slot loses authorization", async () => {
  vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
  const init = gate();
  const authorize = vi.fn(async () => false).mockResolvedValueOnce(true);
  const lanes = supervisor(undefined, undefined, undefined, undefined, undefined, {
    demand: { configuredFloor: () => 0, report() {}, forget() {}, authorize },
  });
  await lanes.register();
  beforeInitialize = () => init.promise;
  const targets = [{ mode: "org" as const, orgId: "a", count: 2 }];
  const warming = lanes.prewarm(targets, new AbortController().signal, "prewarm");
  await vi.advanceTimersByTimeAsync(1000);
  expect(authorize).toHaveBeenCalledTimes(2);
  expect(created.filter((l) => l.org === "a")).toHaveLength(1);
  const outcome = await warming;
  init.resolve();
  await vi.advanceTimersByTimeAsync(1);
  expect(lanes.warmStatus(targets)).toBe(0);
  expect(outcome).toBe(false);
  expect(created.at(-1)?.peer.closed).toBe(true);
});

it("refuses a multiplexer directory outside the Engine staging directory", () => {
  expect(() =>
    supervisor(undefined, undefined, undefined, undefined, undefined, { socketDir: "/other" }),
  ).toThrow("staging directory");
});
