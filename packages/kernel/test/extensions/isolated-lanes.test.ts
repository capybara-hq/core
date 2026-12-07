import { PassThrough } from "node:stream";
import type { StaticExtensionManifest } from "@capybara-hq/plugin-sdk";
import { metrics } from "@opentelemetry/api";
import { MeterProvider, MetricReader } from "@opentelemetry/sdk-metrics";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { STANDARD_CAPACITY } from "../../src/config/capacity-presets.js";
import {
  type BrokerCall,
  type Invocation,
  IsolatedExtensionQuota,
  type IsolatedLaneOptions,
  IsolatedLanes,
  type ServingRole,
  warningWindow,
} from "../../src/extensions/isolated/lanes.js";
import { IsolationObserver } from "../../src/extensions/isolated/metrics.js";
import type {
  GateCredentialSource,
  PostgresGateOptions,
} from "../../src/extensions/isolated/postgres-gate.js";
import {
  IsolatedRpcError,
  IsolatedRpcPeer,
  RpcByteChunk,
  type RpcHandler,
} from "../../src/extensions/isolated/rpc.js";
import {
  ExtensionSandboxCapacityError,
  ExtensionSandboxUnconfirmedCleanupError,
  startExtensionSandbox,
} from "../../src/extensions/isolated/sandbox.js";
import { ExtensionUsageCounters } from "../../src/extensions/isolated/usage.js";
import { createLogger } from "../../src/log.js";

vi.mock("../../src/extensions/isolated/postgres-gate.js", () => ({
  GateTokenLimitError: class extends Error {},
  startPostgresGate: async (options: PostgresGateOptions & { signal: AbortSignal }) => {
    gateSignals.push(options.signal);
    gateOptions.push(options);
    let issued = 0;
    return {
      socket: "/gate/.s.PGSQL.5432",
      issueToken: () => `gate-token-${++issued}`,
      close: async () => {},
    };
  },
}));
vi.mock("../../src/extensions/isolated/sandbox.js", { spy: true });

const manifest = { name: "isolated-fixture" } as StaticExtensionManifest;
const live = new Set<IsolatedRpcPeer>();
const gateSignals: AbortSignal[] = [];
const gateOptions: PostgresGateOptions[] = [];
/** Held by the host for the gate's upstream login: never sent to the child. */
const GATE_PASSWORD = "gate-only-dedicated-password";
const gateCredential: GateCredentialSource = {
  current: () => ({ revision: 1, password: GATE_PASSWORD }),
  recover: async () => undefined,
};
const supervisors: IsolatedLanes[] = [];
let handleInvocation: RpcHandler;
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
    sandbox: {
      engineUrl: "http://engine-proxy",
      image: "test-image",
      postgresSocket: "/db/.s.PGSQL.5432",
      packageRoot: "/test-extension",
    },
    credential: {
      login: "test",
      url: "postgresql://test@localhost:5432/db?host=%2Frun%2Fextension-postgres",
      database: "db",
      source: gateCredential,
    },
    socketDir: "/test-gates",
    rls: "enforce",
    signal: new AbortController().signal,
    quota,
    revision,
    onCrash,
    cleanupFault: () => {},
    broker,
    observer,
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
  scope: string;
  init: Record<string, unknown>;
};
const created: FixtureLane[] = [];

beforeEach(() => {
  created.length = 0;
  gateSignals.length = 0;
  gateOptions.length = 0;
  beforeInitialize = undefined;
  handleInvocation = (_method, payload) => (payload as Request).args.at(0);
  vi.mocked(startExtensionSandbox).mockImplementation(async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const stderr = new PassThrough();
    let finish!: () => void;
    const exited = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const peer = new IsolatedRpcPeer(input, output, {
      onClose: () => {
        live.delete(peer);
        finish();
      },
      handle: async (method, payload, signal) => {
        if (method === "initialize") {
          const init = payload as { nonce: string; mode: string; orgId?: string };
          created.push({
            peer,
            scope: init.mode,
            init: payload as Record<string, unknown>,
            ...(init.orgId !== undefined ? { org: init.orgId } : {}),
          });
          await beforeInitialize?.(init.orgId, stderr);
          return { nonce: init.nonce, manifest, callbacks: [] };
        }
        return handleInvocation(method, payload, signal);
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

function org(orgId: string, role: ServingRole = "api", signal?: AbortSignal): Invocation {
  return { orgId, role, mode: "org", signal };
}

it("evicts the least recently used idle lane when a fifth organization arrives", async () => {
  const lanes = supervisor();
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

it("gives an org lane gate tokens while a call is live and never the database password", async () => {
  const lanes = supervisor();
  await lanes.register();
  let handle = "";
  handleInvocation = async (_method, payload) => {
    const { invocation } = payload as Request;
    handle = invocation;
    const lane = created.at(-1);
    if (!lane) throw new Error("Expected a serving lane");
    await expect(
      lane.peer.call("gate.token", { invocation: "invented", args: [] }),
    ).rejects.toMatchObject({ code: "refused" });
    await expect(
      lane.peer.call("gate.token", { invocation, args: ["extra"] }),
    ).rejects.toMatchObject({ code: "refused" });
    return [
      await lane.peer.call("gate.token", { invocation, args: [] }),
      await lane.peer.call("gate.token", { invocation, args: [] }),
    ];
  };
  await expect(lanes.invoke("run", [], org("a"))).resolves.toEqual([
    "gate-token-1",
    "gate-token-2",
  ]);
  const lane = created.find((entry) => entry.org === "a");
  if (!lane) throw new Error("Expected the org lane");
  // a settled call's handle issues nothing
  await expect(
    lane.peer.call("gate.token", { invocation: handle, args: [] }),
  ).rejects.toMatchObject({ code: "refused" });
  // the gate gets the host's credential source; the child's endpoint and sandbox carry no password
  expect(gateOptions).toHaveLength(1);
  expect(gateOptions[0]?.credential.current().password).toBe(GATE_PASSWORD);
  expect(lane.init.db).toEqual({
    login: "test",
    url: "postgresql://test@localhost:5432/db?host=%2Frun%2Fextension-postgres",
  });
  expect(JSON.stringify(created.map((entry) => entry.init))).not.toContain(GATE_PASSWORD);
  expect(JSON.stringify(vi.mocked(startExtensionSandbox).mock.calls)).not.toContain(GATE_PASSWORD);
  // a deployment lane has no gate
  handleInvocation = async (_method, payload) => {
    const { invocation } = payload as Request;
    const deployment = created.at(-1);
    return deployment?.peer
      .call("gate.token", { invocation, args: [] })
      .catch((error: { code?: string }) => error.code);
  };
  await expect(lanes.invoke("run", [], { mode: "deployment", role: "api" })).resolves.toBe(
    "refused",
  );
  expect(gateOptions).toHaveLength(1);
});

it("waits for a serving lane while running setup in the reserved slot", async () => {
  const lanes = supervisor();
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
      await expect(call(firstHandle)).rejects.toMatchObject({ code: "refused" });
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
  expect(quota.atCapacity("control")).toBe(true);

  const replacement = supervisor(quota, "revision-b");
  const registration = replacement.register();
  await vi.advanceTimersByTimeAsync(250);
  expect(retryRemove).toHaveBeenCalledTimes(1);
  expect(quota.atCapacity("control")).toBe(true);

  await vi.advanceTimersByTimeAsync(500);
  expect(retryRemove).toHaveBeenCalledTimes(2);
  await expect(registration).resolves.toEqual([]);
});

it("bounds each role queue and rotates admission across organizations", async () => {
  const lanes = supervisor();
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
  const first = lanes.invoke("run", ["e-api"], org("e"));
  const second = lanes.invoke("run", ["e-worker"], org("e", "worker"));
  const third = lanes.invoke("run", ["e-worker-2"], org("e", "worker"));
  const sameRole = Array.from({ length: 3 }, (_, index) => lanes.invoke("run", [index], org("e")));
  const other = lanes.invoke("run", ["f"], org("f"));
  try {
    await expect(lanes.invoke("run", ["overflow"], org("e"))).rejects.toMatchObject({
      code: "overloaded",
    });
    cancel.abort();
    await rejection;
    active.get("a")?.resolve();
    active.get("b")?.resolve();
    await expect(Promise.all([first, other])).resolves.toEqual(["e-api", "f"]);
    const newcomers = created.filter((lane) => lane.org === "e" || lane.org === "f");
    expect(newcomers.slice(0, 2).map((lane) => lane.org)).toEqual(["e", "f"]);
  } finally {
    for (const held of active.values()) held.resolve();
    await Promise.allSettled([...running, first, second, third, ...sameRole, other]);
  }
});

it("admits eight simultaneous calls to a warm lane without consuming its queue", async () => {
  const lanes = supervisor();
  await lanes.register();
  await lanes.invoke("run", ["warm"], org("a"));
  const args = Array.from({ length: 8 }, (_, index) => index);
  const wave = args.map((index) => lanes.invoke("run", [index], org("a")));
  await expect(Promise.all(wave)).resolves.toEqual(args);
});

it("serves 32 overlapping broker requests from four warm org lanes", async () => {
  const entered = gate();
  const release = gate();
  let active = 0;
  const lanes = supervisor(undefined, undefined, undefined, async (_method, _args, scope) => {
    if (++active === 32) entered.resolve();
    await release.promise;
    return scope.orgId;
  });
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
  } finally {
    release.resolve();
  }
  await expect(wave).resolves.toEqual(requested);
});

it("admits an organization's worker call behind an API waiter", async () => {
  vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
  const lanes = supervisor();
  await lanes.register();
  await lanes.invoke("run", ["worker"], org("a", "worker"));
  const started = Array.from({ length: 8 }, gate);
  const reset = gate();
  handleInvocation = async (_method, payload) => {
    const [arg] = (payload as Request).args;
    if (typeof arg === "number") {
      started[arg]?.resolve();
      await reset.promise;
    }
    return arg;
  };
  const active = [];
  for (const [index, entered] of started.entries()) {
    active.push(lanes.invoke("run", [index], org("a")));
    await entered.promise;
  }
  const waiting = lanes.invoke("run", ["api"], org("a"));
  let reply: unknown;
  const worker = lanes.invoke("run", ["worker"], org("a", "worker")).then((value) => {
    reply = value;
  });
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(reply).toBe("worker");
  } finally {
    reset.resolve();
    await Promise.allSettled([...active, waiting, worker]);
  }
});

it("queues concurrent setup checks in the reserved process slot", async () => {
  vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
  const lanes = supervisor();
  await lanes.register();
  const started = gate();
  const release = gate();
  handleInvocation = async (_method, payload) => {
    const [name] = (payload as Request).args;
    if (name === "first") {
      started.resolve();
      await release.promise;
    }
    return name;
  };
  const first = lanes.invoke("check", ["first"], { orgId: "a", mode: "setupCheck" });
  await started.promise;
  const queued = lanes.invoke("check", ["second"], { orgId: "b", mode: "setupCheck" });
  void queued.catch(() => {});
  release.resolve();
  await expect(first).resolves.toBe("first");
  await vi.advanceTimersByTimeAsync(500);
  await expect(queued).resolves.toBe("second");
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

it("rejects excess ingress on its own lane and preserves another organization's capacity", async () => {
  vi.useFakeTimers({ toFake: ["performance"] });
  const lanes = supervisor();
  await lanes.register();
  await lanes.invoke("run", ["warm"], org("b"));
  handleInvocation = async (_method, payload) => {
    const { invocation, args } = payload as Request;
    if (args[0] === "other") {
      const other = created.find((lane) => lane.org === "b");
      return other?.peer.call("broker.scope", { invocation, args: [] });
    }
    const current = created.find((lane) => lane.org === "a");
    if (!current) throw new Error("Expected a serving lane");
    const upload = new RpcByteChunk({ invocation, args: [] }, new Uint8Array(220 * 1024));
    await expect(current.peer.call("broker.storage.write", upload)).resolves.toEqual({
      org: "a",
      role: "api",
    });
    await expect(current.peer.call("broker.storage.write", upload)).rejects.toMatchObject({
      code: "overloaded",
    });
    return current.peer.call("broker.scope", { invocation, args: [] });
  };
  await expect(lanes.invoke("run", ["burst"], org("a"))).resolves.toEqual({
    org: "a",
    role: "api",
  });
  await expect(lanes.invoke("run", ["other"], org("b"))).resolves.toEqual({
    org: "b",
    role: "api",
  });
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

it("keeps the selected lane draining as warm organizations renew their calls", async () => {
  vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
  const lanes = supervisor();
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
    expect(started).not.toContain("a-renewed");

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
  const lanes = supervisor();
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

it("gives a reused serving slot its own ingress allowance", async () => {
  vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
  const lanes = supervisor();
  await lanes.register();
  handleInvocation = async (_method, payload) => {
    const { invocation, args } = payload as Request;
    const [name] = args;
    const lane = created.find((entry) => entry.org === name);
    if (!lane) throw new Error("Expected a serving lane");
    const upload = (size: number) =>
      lane.peer.call(
        "broker.storage.write",
        new RpcByteChunk({ invocation, args: [] }, new Uint8Array(size * 1024)),
      );
    if (name === "a") {
      await upload(220);
      await upload(170);
    }
    if (name === "e") {
      try {
        await upload(220);
      } catch (error) {
        if (error instanceof IsolatedRpcError) return error.code;
        throw error;
      }
    }
    return name;
  };
  for (const name of ["a", "b", "c", "d"]) await lanes.invoke("run", [name], org(name));
  const replacement = lanes.invoke("run", ["e"], org("e"));
  await vi.advanceTimersByTimeAsync(250);
  await expect(replacement).resolves.toBe("e");
});

it("revokes an idle organization's gate immediately and leaves other lanes available", async () => {
  const lanes = supervisor();
  await lanes.register();
  await lanes.invoke("run", ["a"], org("a"));
  await lanes.invoke("run", ["b"], org("b"));
  const [revoked, unaffected] = gateSignals;

  lanes.revokeOrg("a");

  expect(revoked?.aborted).toBe(true);
  expect(unaffected?.aborted).toBe(false);
  await expect(lanes.invoke("run", ["still running"], org("b"))).resolves.toBe("still running");
  expect(created.find((lane) => lane.org === "a")?.peer.closed).toBe(true);
  expect(created.filter((lane) => lane.org === "b")).toHaveLength(1);
});

it("revokes a gate while its serving lane is initializing", async () => {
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
    expect(gateSignals[0]?.aborted).toBe(true);
    await expect(invocation).rejects.toMatchObject({ code: "cancelled" });
    expect(created.find((lane) => lane.org === "a")?.peer.closed).toBe(true);
  } finally {
    initialize.resolve();
  }
});

it("shares a bounded preflight budget across organizations and releases reservations once", async () => {
  const quota = new IsolatedExtensionQuota();
  const lanes = supervisor(quota);
  await lanes.register();
  const held = Array.from({ length: 8 }, () => quota.admitPreflight("a"));
  try {
    expect(() => quota.admitPreflight("a")).toThrow(
      expect.objectContaining({ code: "overloaded" }),
    );
    for (const name of ["b", "c", "d"]) {
      held.push(...Array.from({ length: 8 }, () => quota.admitPreflight(name)));
    }
    expect(() => quota.admitPreflight("e")).toThrow(
      expect.objectContaining({ code: "overloaded" }),
    );
    await expect(lanes.invoke("run", ["full"], org("e"))).rejects.toMatchObject({
      code: "overloaded",
    });

    held[0]?.();
    held[0]?.();
    const replacement = quota.admitPreflight("a");
    held.push(replacement);
    expect(() => quota.admitPreflight("e")).toThrow(
      expect.objectContaining({ code: "overloaded" }),
    );
  } finally {
    for (const release of held) release();
  }
  await expect(lanes.invoke("run", ["available"], org("e"))).resolves.toBe("available");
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
    ).toBeCloseTo(1 / 8);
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

  it("rejects with a reason when the queue is full and applies a raised call limit to new admissions", async () => {
    // Three lanes' worth of calls per replica, one lane for the org, one call per lane.
    let limits = { ...STANDARD_CAPACITY, servingLanes: 3, callsPerLane: 1, maxQueued: 1 };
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
    // Hot: a raised call limit admits the waiting call and the next one on the same lane.
    limits = { ...limits, callsPerLane: 4, maxQueued: 4 };
    await expect(lanes.invoke("run", ["raised"], org("a"))).resolves.toBe("raised");
    held.resolve();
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
    vi.mocked(startExtensionSandbox).mockRejectedValueOnce(
      new ExtensionSandboxCapacityError("The extension Engine guard is at its launch limit"),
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
});
