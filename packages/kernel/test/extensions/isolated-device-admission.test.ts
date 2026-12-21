import { appendFileSync } from "node:fs";
import { PassThrough } from "node:stream";
import type { StaticExtensionManifest } from "@capybara-hq/plugin-sdk";
import { afterEach, expect, it, vi } from "vitest";
import { STANDARD_CAPACITY } from "../../src/config/capacity-presets.js";
import {
  type ChildInvoke,
  childInvokeSchema,
  DEVICE_CONTROLS,
  e2bChildInvokeSchema,
  kubernetesChildInvokeSchema,
} from "../../src/extensions/isolated/child-protocol.js";
import { DEVICE_WORK_METHODS } from "../../src/extensions/isolated/codecs/device-arguments.js";
import {
  CANCELLATION_GRACE_MS,
  DeviceCleanupAllowance,
  type DeviceExecPin,
  type Invocation,
  IsolatedExtensionQuota,
  IsolatedLanes,
} from "../../src/extensions/isolated/lanes.js";
import { IsolationObserver } from "../../src/extensions/isolated/metrics.js";
import { IsolatedRpcPeer } from "../../src/extensions/isolated/rpc.js";
import { startExtensionSandbox } from "../../src/extensions/isolated/sandbox.js";
import { testEngineBackend } from "../helpers/engine-backend.js";

vi.mock("../../src/extensions/isolated/sandbox.js", { spy: true });
vi.mock("../../src/extensions/isolated/pg-multiplexer.js", () => ({
  startPgMultiplexer: async () => ({
    openLane: async () => ({ socketPath: "/test", close: async () => {} }),
    close: async () => {},
  }),
}));

const manifest = { name: "device-test" } as StaticExtensionManifest;
const owners: IsolatedLanes[] = [];
const peers: IsolatedRpcPeer[] = [];
const seen: ChildInvoke[] = [];
const events: string[] = [];
const capacity: string[] = [];
const prepared: unknown[] = [];
let handle: (call: ChildInvoke, peer: IsolatedRpcPeer) => Promise<unknown>;
let failStart = false;
function gate() {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}
function quota(streams = 2) {
  return new IsolatedExtensionQuota(() => ({
    ...STANDARD_CAPACITY,
    callsPerLane: 1,
    standardStreamsPerLane: streams,
    maxLanesPerGroup: 1,
    idleReapMs: 1000,
  }));
}
async function start(
  shared = quota(),
  revision = "one",
  broker = async (_method: string, _args: unknown[], scope: Invocation): Promise<unknown> =>
    scope.deviceWork ?? null,
) {
  vi.mocked(startExtensionSandbox).mockImplementation(async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const exit = gate();
    const peer: IsolatedRpcPeer = new IsolatedRpcPeer(input, output, {
      lease: "accept",
      onClose: exit.open,
      handle: async (method, payload) => {
        if (method === "initialize") {
          if (failStart) throw new Error("cold failure");
          return { nonce: (payload as { nonce: string }).nonce, manifest, callbacks: [] };
        }
        if (method === "config.prepare") {
          prepared.push(payload);
          return null;
        }
        if (method !== "invoke") return null;
        const call = childInvokeSchema.parse(payload);
        seen.push(call);
        return handle(call, peer);
      },
    });
    peers.push(peer);
    return {
      input,
      output,
      stderr: new PassThrough(),
      exited: exit.promise,
      close: async () => peer.close(),
    };
  });
  const lanes = new IsolatedLanes({
    manifest,
    entry: "index.js",
    backend: testEngineBackend({ image: "test", socketDir: "/test" }),
    package: { root: "/fixture", files: new Map() },
    postgres: { kind: "socket", path: "/test", port: 5432 },
    credential: {
      login: "test",
      url: "postgresql://test@localhost/test",
      database: "test",
      schema: "plugin_test",
      source: {
        current: () => ({ revision: 1, password: "test" }),
        recover: async () => undefined,
      },
    },
    databaseTimeouts: { statementMs: 60000, idleInTransactionMs: 30000 },
    session: "test-host",
    socketDir: "/test",
    rls: "enforce",
    signal: new AbortController().signal,
    broker,
    quota: shared,
    revision,
    observer: Object.assign(new IsolationObserver(manifest.name, revision, () => "other"), {
      deviceCapacity(work: string, event: string) {
        capacity.push(`${work}.${event}`);
      },
    }),
    onCrash: () => {},
    cleanupFault: () => {},
  });
  owners.push(lanes);
  await lanes.register();
  return lanes;
}
afterEach(async () => {
  await Promise.all(owners.splice(0).map((x) => x.close()));
  for (const peer of peers.splice(0)) peer.close();
  capacity.length = 0;
  seen.length = events.length = prepared.length = 0;
  failStart = false;
  vi.useRealTimers();
  vi.restoreAllMocks();
});
const base: Invocation = { mode: "org", role: "api", orgId: "a", admission: { accountId: "p" } };
const stream: Invocation = { ...base, work: "stream", lease: { hardMs: 60000 } };
const exec: Invocation = { ...stream, deviceWork: "exec" };
function control(
  lanes: IsolatedLanes,
  deviceWork: Exclude<Invocation["deviceWork"], undefined | "exec">,
  more: Partial<Invocation> = {},
) {
  return lanes.invoke(`device-provider.${deviceWork}`, [], { ...base, deviceWork, ...more });
}
function observe<T>(pending: Promise<T>) {
  return pending.catch((error) => error.code ?? "failed");
}
it("reserves device controls only for provider stops and the kernel cancellation pin", () => {
  const stops = ["kill", "stopTree", "stopHostService", "stopService"];
  expect([...DEVICE_CONTROLS].sort()).toEqual([...stops, "cancel"].sort());
  for (const method of stops) expect(DEVICE_WORK_METHODS).toContain(method);
  expect(DEVICE_WORK_METHODS).not.toContain("cancel");
});

it("reaches stop and cancellation callbacks with every ordinary RPC and service permit occupied", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  const shared = quota(1);
  const release = gate(),
    stop = gate();
  const lanes = await start(shared, "one", async (method, _args, scope) => {
    events.push(method);
    if (method === "ordinary") await release.promise;
    if (scope.deviceWork === "stopTree") await stop.promise;
    return scope.deviceWork ?? null;
  });
  handle = async (call, peer) =>
    peer.call(
      call.callback === "run" || call.callback === "device-provider.exec"
        ? "ordinary"
        : "broker.device.control",
      {
        invocation: call.invocation,
        args: [],
      },
    );
  let pin!: DeviceExecPin;
  const config = { sentinel: "ordinary" };
  const active = [
    observe(lanes.invoke("run", [], { ...base, config })),
    observe(
      lanes.invoke("device-provider.exec", [], {
        ...exec,
        config,
        onExecBound: (value) => {
          pin = value;
        },
      }),
    ),
  ];
  await vi.advanceTimersByTimeAsync(0);
  expect(events).toEqual(["ordinary", "ordinary"]);
  const held = await Promise.all(
    // 30 principals fill the extension's 32 serving callbacks (#1519: one principal alone keeps
    // a newcomer's headroom free)
    Array.from({ length: 30 }, (_, index) => shared.servingCallback(`ordinary-${index}`)),
  );
  // A principal within its permits waits for the full extension instead of being refused.
  const gone = new AbortController();
  const extra = shared.servingCallback("extra", [gone.signal]);
  expect(extra).toBeInstanceOf(Promise);
  void Promise.resolve(extra).catch(() => {});
  const stopping = observe(control(lanes, "stopTree", { config: { sentinel: "private" } }));
  const cancel = observe(control(lanes, "cancel", { execPin: pin }));
  await vi.advanceTimersByTimeAsync(0);
  expect(events.slice(2)).toEqual(["broker.device.control", "broker.device.control"]);
  expect(await cancel).toBe("cancel");
  expect(
    seen
      .slice(0, 2)
      .every((call) => call.configVersion === seen[0]?.configVersion && !!call.configVersion),
  ).toBe(true);
  expect(seen.slice(2).every((call) => !call.configVersion)).toBe(true);
  expect(JSON.stringify(prepared)).not.toContain("private");
  const pending = new AbortController();
  const queued = observe(control(lanes, "kill", { signal: pending.signal }));
  pending.abort();
  expect(await queued).toBe("cancelled");
  stop.open();
  expect(await stopping).toBe("stopTree");
  for (const method of ["kill", "stopTree", "stopHostService", "stopService"] as const)
    expect(await control(lanes, method)).toBe(method);
  gone.abort();
  for (const slot of held) slot.release();
  release.open();
  expect(await Promise.all(active)).toEqual([null, "exec"]);
  expect(await lanes.invoke("run", [], { ...base, config: { sentinel: "new" } })).toBe(null);
  expect(seen.at(-1)?.configVersion).toBeTruthy();
  expect(seen.at(-1)?.configVersion).not.toBe(seen[0]?.configVersion);
  expect(shared.admission.reserved("stream") + shared.admission.reserved("unary")).toBe(0);
});
it("rejects mismatched or unbound control, ordinary calls impersonating controls and duplicate callbacks", async () => {
  const held = gate();
  const lanes = await start(undefined, "one", async (method) => {
    // Keep only the first control callback live while its duplicate is checked.
    if (method === "broker.device.control") await held.promise;
    return true;
  });
  handle = async (call, peer) => {
    const send = () =>
      peer.call("broker.device.control", { invocation: call.invocation, args: [] });
    if (call.callback === "run") {
      held.open();
      return observe(send());
    }
    const refused = await observe(
      peer.call("broker.credential", { invocation: call.invocation, args: [] }),
    );
    const first = observe(send());
    const second = observe(send());
    held.open();
    return Promise.all([first, second, refused]);
  };
  expect(await observe(lanes.invoke("device-provider.kill", [], base))).toBe("refused");
  expect(await observe(lanes.invoke("run", [], { ...base, deviceWork: "kill" }))).toBe("refused");
  expect(await control(lanes, "kill")).toEqual([true, "overloaded", "refused"]);
  expect(await lanes.invoke("run", [], base)).toBe("refused");
});
it("reserves a foreground stream across orgs and revisions and lets a viewer pass a queued exec", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  const shared = quota();
  const old = await start(shared),
    next = await start(shared, "two"),
    other = await start();
  const release = gate();
  handle = async (call) => {
    if (call.args[0] === "held") await release.promise;
    return call.args[0];
  };
  const first = observe(old.invoke("device-provider.exec", ["held"], exec));
  await vi.advanceTimersByTimeAsync(0);
  const queued = observe(next.invoke("device-provider.exec", ["queued"], { ...exec, orgId: "b" }));
  const abort = new AbortController();
  const blocked = observe(
    old.invoke("device-provider.exec", ["blocked"], {
      ...exec,
      admission: { accountId: "other" },
      signal: abort.signal,
    }),
  );
  const viewer = observe(next.invoke("viewer", ["viewer"], { ...stream, orgId: "b" }));
  const independent = observe(other.invoke("device-provider.exec", ["independent"], exec));
  await vi.advanceTimersByTimeAsync(0);
  expect(seen.map((x) => x.args[0]).sort()).toEqual(["held", "independent", "viewer"]);
  expect(shared.admission.size).toBe(2);
  abort.abort();
  expect(await blocked).toBe("cancelled");
  release.open();
  expect(await Promise.all([first, queued, viewer, independent])).toEqual([
    "held",
    "queued",
    "viewer",
    "independent",
  ]);
  expect(shared.admission.reserved("stream")).toBe(0);
});
it("releases reservations on failed cold start and rejects queued controls on lane loss", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  const shared = quota(1);
  const old = await start(shared),
    next = await start(shared, "two");
  failStart = true;
  await expect(old.invoke("device-provider.exec", [], exec)).rejects.toThrow();
  failStart = false;
  expect(shared.admission.reserved("stream")).toBe(0);
  expect(capacity).toEqual(["exec.reserve", "exec.release"]);
  const hold = gate();
  handle = async () => {
    await hold.promise;
    return null;
  };
  const running = observe(next.invoke("device-provider.exec", [], exec));
  const stop = observe(control(next, "stopTree"));
  await vi.advanceTimersByTimeAsync(0);
  expect(seen).toHaveLength(2);
  const waiting = observe(control(next, "kill"));
  const peer = peers.at(-1);
  await vi.advanceTimersByTimeAsync(1001);
  expect(peer?.closed).toBe(false);
  peer?.close();
  await vi.advanceTimersByTimeAsync(0);
  hold.open();
  expect(await waiting).toBe("closed");
  await Promise.all([running, stop]);
  expect(capacity.filter((x) => x.endsWith(".release"))).toHaveLength(3);
  expect(shared.admission.reserved("stream")).toBe(0);
});
it("bounds host cleanup independently and releases only once", () => {
  const pool = new DeviceCleanupAllowance();
  const a = pool.tryAcquire(),
    b = pool.tryAcquire();
  expect(a).toBeTypeOf("function");
  expect(b).toBeTypeOf("function");
  expect(pool.tryAcquire()).toBeUndefined();
  a?.();
  a?.();
  const c = pool.tryAcquire();
  expect(pool.tryAcquire()).toBeUndefined();
  b?.();
  c?.();
});

it("protects a control-only lane through idle reap and reaps it after release", async () => {
  vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
  const lanes = await start();
  const hold = gate();
  handle = async () => {
    await hold.promise;
    return true;
  };
  const active = observe(control(lanes, "kill"));
  await vi.advanceTimersByTimeAsync(0);
  const peer = peers.at(-1);
  expect(capacity).toEqual(["kill.reserve", "kill.dispatch"]);
  const expired = Array.from({ length: 8 }, () =>
    observe(control(lanes, "stopService", { deadline: performance.now() + 100 })),
  );
  await expect(control(lanes, "stopTree")).rejects.toMatchObject({ reason: "queue_full" });
  await vi.advanceTimersByTimeAsync(1001);
  expect(await Promise.all(expired)).toEqual(Array(8).fill("deadline"));
  expect(peer?.closed).toBe(false);
  expect(seen).toHaveLength(1);
  hold.open();
  expect(await active).toBe(true);
  await vi.advanceTimersByTimeAsync(1001);
  expect(peer?.closed).toBe(true);
  expect(capacity).toEqual(["kill.reserve", "kill.dispatch", "kill.release"]);
});

it("retains the foreground slot through settlement, preserving the account across connections", async () => {
  vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
  const hold = gate();
  const shared = quota(2);
  const lanes = await start(shared);
  handle = async () => true;
  const first = observe(
    lanes.invoke("device-provider.exec", [], { ...exec, settleExec: async () => hold.promise }),
  );
  await vi.advanceTimersByTimeAsync(0);
  const next = observe(
    lanes.invoke("device-provider.exec", [], {
      ...exec,
      orgId: "b",
      admission: { accountId: "p", connectionId: "connection" },
    }),
  );
  await vi.advanceTimersByTimeAsync(0);
  expect(shared.admission.reserved("stream")).toBe(1);
  expect(shared.admission.size).toBe(1);
  expect(seen).toHaveLength(1);
  expect(await lanes.invoke("device-provider.startBackground", [], base)).toBe(true);
  expect(shared.admission.reserved("unary")).toBe(0);
  hold.open();
  expect(await Promise.all([first, next])).toEqual([true, true]);
  expect(shared.admission.reserved("stream")).toBe(0);
});

it("shares the ordinary stream limit between viewers and foreground across groups", async () => {
  vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
  const shared = new IsolatedExtensionQuota(() => ({
    ...STANDARD_CAPACITY,
    maxStreamsPerPrincipal: 1,
  }));
  const lanes = await start(shared);
  const hold = gate();
  handle = async () => {
    await hold.promise;
    return true;
  };
  const viewer = observe(lanes.invoke("device-provider.openStream", [], stream));
  await vi.advanceTimersByTimeAsync(0);
  const pending = observe(lanes.invoke("device-provider.exec", [], { ...exec, orgId: "b" }));
  await vi.advanceTimersByTimeAsync(0);
  expect(shared.admission.size).toBe(1);
  expect(shared.admission.reserved("stream")).toBe(1);
  hold.open();
  expect(await Promise.all([viewer, pending])).toEqual([true, true]);
  expect(shared.admission.reserved("stream")).toBe(0);
});

it("pins cancellation to the live exec on its original lane and never falls back", async () => {
  vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
  const shared = new IsolatedExtensionQuota(() => ({
    ...STANDARD_CAPACITY,
    standardStreamsPerLane: 1,
    maxLanesPerGroup: 2,
  }));
  const lanes = await start(shared);
  const release = gate();
  let owner: IsolatedRpcPeer | undefined;
  let pin!: DeviceExecPin;
  handle = async (call, peer) => {
    if (call.callback === "device-provider.cancel") return peer === owner;
    if (call.callback === "device-provider.exec") owner = peer;
    await release.promise;
    return true;
  };
  const viewer = observe(lanes.invoke("viewer", [], stream));
  await vi.advanceTimersByTimeAsync(0);
  const running = observe(
    lanes.invoke("device-provider.exec", [], {
      ...exec,
      onExecBound: (p) => {
        pin = p;
      },
    }),
  );
  await vi.advanceTimersByTimeAsync(0);
  expect(seen).toHaveLength(2);
  expect(owner).toBeDefined();
  expect(await observe(control(lanes, "cancel", { execPin: pin }))).toBe(true);
  expect(await observe(control(lanes, "cancel"))).toBe("refused");
  expect(await observe(control(lanes, "cancel", { execPin: { ...pin } }))).toBe("refused");
  expect(await observe(control(lanes, "cancel", { execPin: pin, orgId: "b" }))).toBe("refused");
  expect(await observe(control(lanes, "cancel", { execPin: pin, role: "worker" }))).toBe("refused");
  owner?.close();
  await vi.advanceTimersByTimeAsync(0);
  expect(await observe(control(lanes, "cancel", { execPin: pin }))).toBe("refused");
  expect(seen).toHaveLength(3);
  release.open();
  await Promise.all([viewer, running]);
});

it("admits separate bounded stop and cancellation preflights with the unary budget full", () => {
  const shared = new IsolatedExtensionQuota(() => ({
    ...STANDARD_CAPACITY,
    servingLanes: 1,
    callsPerLane: 1,
  }));
  const ordinary = shared.call("unary", "standard");
  expect(shared.hasCall("unary", "standard")).toBe(false);
  let stop!: () => void;
  expect(() => {
    stop = shared.admitDevicePreflight("device-provider.stopTree", "stopTree", "rev", "org-a");
  }).not.toThrow();
  const cancel = shared.admitDevicePreflight("device-provider.cancel", "cancel", "rev", "org-a");
  expect(() =>
    shared.admitDevicePreflight("device-provider.kill", "kill", "rev", "org-a"),
  ).toThrow();
  expect(() =>
    shared.admitDevicePreflight("device-provider.cancel", "cancel", "rev", "org-a"),
  ).toThrow();
  stop();
  stop();
  const kill = shared.admitDevicePreflight("device-provider.kill", "kill", "rev", "org-a");
  expect(() =>
    shared.admitDevicePreflight("device-provider.stopService", "stopService", "rev", "org-a"),
  ).toThrow();
  kill();
  cancel();
  expect(() =>
    shared.admitDevicePreflight("device-provider.exec", "kill", "rev", "org-a"),
  ).toThrow();
  expect(() =>
    shared.admitDevicePreflight(
      "device-provider.kill",
      "kill",
      "rev",
      "org-a",
      AbortSignal.abort(),
    ),
  ).toThrow();
  expect(() =>
    shared.admitDevicePreflight(
      "device-provider.kill",
      "kill",
      "rev",
      "org-a",
      undefined,
      performance.now(),
    ),
  ).toThrow();
  expect(shared.hasCall("unary", "standard")).toBe(false);
  ordinary();
});

it.each([1, 2, 3, 8])(
  "bounds stop and cancel by org and revision at %i serving lanes",
  (servingLanes) => {
    const shared = new IsolatedExtensionQuota(() => ({ ...STANDARD_CAPACITY, servingLanes }));
    const cap = Math.max(2, servingLanes);
    const share = Math.ceil(cap / 2);
    const held: (() => void)[] = [];
    for (const method of ["kill", "cancel"] as const) {
      const reserve = (org: string, revision = "rev") =>
        shared.admitDevicePreflight(`device-provider.${method}`, method, revision, org);
      for (let i = 0; i < share; i++) held.push(reserve("a"));
      expect(() => reserve("a")).toThrow(
        expect.objectContaining({ reason: "preflight_limit", limit: "org" }),
      );
      for (let i = share; i < cap; i++) held.push(reserve("b"));
      expect(() => reserve("c")).toThrow(
        expect.objectContaining({ reason: "preflight_limit", limit: undefined }),
      );
      reserve("a", "other")();
    }
    shared.call("unary", "standard")();
    for (const release of held) {
      release();
      release();
    }
    for (let i = 0; i < share; i++)
      shared.admitDevicePreflight("device-provider.kill", "kill", "rev", "a")();
  },
);

it("counts cutover wait against the original control delivery budget", async () => {
  vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
  const lanes = await start();
  const resume = lanes.freezeDispatch();
  let observed = 0;
  const hold = gate();
  handle = async () => {
    await hold.promise;
    return true;
  };
  const pending = observe(control(lanes, "kill")).then((x) => {
    observed++;
    return x;
  });
  await vi.advanceTimersByTimeAsync(4000);
  resume();
  await vi.advanceTimersByTimeAsync(1100);
  hold.open();
  await vi.advanceTimersByTimeAsync(0);
  expect(observed).toBe(1);
  expect(await pending).toBe("deadline");
});

it("limits erasure to one permit until the underlying work drains", async () => {
  const pool = new DeviceCleanupAllowance();
  const hold = gate();
  const abort = new AbortController();
  const attempt = () =>
    pool.tryRunErasure(
      async () => {
        await hold.promise;
        return true;
      },
      abort.signal,
      performance.now() + 10000,
      () => {},
    );
  const first = attempt();
  await Promise.resolve();
  expect(attempt()).toBeUndefined();
  const emergency = pool.tryAcquire();
  expect(emergency).toBeTypeOf("function");
  expect(pool.tryAcquire()).toBeUndefined();
  emergency?.();
  abort.abort();
  await expect(first).rejects.toBeDefined();
  expect(attempt()).toBeUndefined();
  hold.open();
  const next = await vi.waitFor(() => {
    const work = pool.tryRunErasure(
      async () => true,
      new AbortController().signal,
      performance.now() + 10000,
      () => {},
    );
    expect(work).toBeDefined();
    return work;
  });
  expect(next).toBe(true);
});

it("forbids config on E2B and Kubernetes tickets while other device execs still require it", () => {
  const ticket = { callback: "device-provider.exec", invocation: "one", args: [] };
  const configured = { ...ticket, configVersion: "v1" };
  expect(kubernetesChildInvokeSchema.safeParse(ticket).success).toBe(true);
  expect(kubernetesChildInvokeSchema.safeParse(configured).success).toBe(false);
  expect(e2bChildInvokeSchema.safeParse(ticket).success).toBe(true);
  expect(e2bChildInvokeSchema.safeParse(configured).success).toBe(false);
  expect(childInvokeSchema.safeParse(ticket).success).toBe(false);
  expect(childInvokeSchema.safeParse(configured).success).toBe(true);
});

const releaseMarginMs = 10;
it.each(Array.from({ length: 8 }, (_, i) => i))(
  "T16: pinned cancel under saturation retires a stuck peer before any reply (%i)",
  async (sample) => {
    vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
    const shared = new IsolatedExtensionQuota(() => ({
      ...STANDARD_CAPACITY,
      servingLanes: 1,
      callsPerLane: 1,
      standardStreamsPerLane: 1,
    }));
    const lanes = await start(shared);
    const caller = new AbortController();
    const stuck = gate();
    const settle = vi.fn(async () => {});
    let pin: DeviceExecPin | undefined;
    let child: IsolatedRpcPeer | undefined;
    let elapsed: number | undefined;
    handle = async (call, peer) => {
      if (call.callback === "device-provider.cancel") return child === peer;
      child = peer;
      await stuck.promise;
      return "late";
    };
    const pending = observe(
      lanes.invoke("device-provider.exec", [], {
        ...exec,
        signal: caller.signal,
        settleExec: settle,
        onExecBound: (value) => {
          pin = value;
        },
      }),
    );
    try {
      await vi.advanceTimersByTimeAsync(0);
      if (!pin || !child) throw Error("The child did not receive the exec");
      expect(shared.hasCall("stream", "standard")).toBe(false);
      let collateral: string | undefined;
      const other = observe(
        lanes.invoke("same-org", [], { ...base, admission: { accountId: "other" } }),
      );
      void other.then((result) => {
        collateral = result;
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(seen.at(-1)?.callback).toBe("same-org");
      expect(peers.at(-1)).toBe(child);
      const held = await Promise.all(
        Array.from({ length: 32 }, (_, i) => shared.servingCallback("T16-" + i)),
      );
      expect(shared.hasCall("unary", "standard")).toBe(false);
      const cancel = observe(control(lanes, "cancel", { execPin: pin }));
      await vi.advanceTimersByTimeAsync(0);
      expect(capacity).toContain("cancel.release");
      expect(await cancel).toBe(true);
      const startAt = performance.now();
      void pending.then(() => {
        elapsed = performance.now() - startAt;
      });
      caller.abort();
      await vi.advanceTimersByTimeAsync(CANCELLATION_GRACE_MS - 1);
      expect(elapsed).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(elapsed).toBeGreaterThanOrEqual(CANCELLATION_GRACE_MS);
      expect(elapsed).toBeLessThanOrEqual(CANCELLATION_GRACE_MS + releaseMarginMs);
      for (const permit of held) permit.release();
      expect(collateral).toBe("closed");
      expect(shared.hasCall("unary", "standard")).toBe(true);
      expect(child.closed).toBe(true);
      expect(shared.hasCall("stream", "standard")).toBe(true);
      expect(capacity.filter((e) => e === "exec.release")).toHaveLength(1);
      expect(await pending).toBe("cancelled");
      stuck.open();
      await vi.advanceTimersByTimeAsync(0);
      expect(settle).not.toHaveBeenCalled();
      expect(await other).toBe("closed");
      expect(seen.filter((c) => c.callback === "same-org")).toHaveLength(1);
      handle = async () => "recovered";
      const backoff = Math.ceil(shared.backoffRemaining("one"));
      expect(backoff).toBe(0);
      await vi.advanceTimersByTimeAsync(backoff);
      const recovery = observe(lanes.invoke("run", [], base));
      await vi.advanceTimersByTimeAsync(0);
      expect(await recovery).toBe("recovered");
      expect(peers.at(-1)).not.toBe(child);
      const out = process.env.CAPYBARA_TEST_DEVICE_REPORT;
      if (out)
        appendFileSync(
          `${out}/pin.jsonl`,
          JSON.stringify({
            sample,
            backoff,
            elapsed,
            graceMs: CANCELLATION_GRACE_MS,
            releaseMarginMs,
            sameLane: collateral,
            termination: "grace",
            recovery: "new lane on demand without crash backoff",
          }) + "\n",
        );
    } finally {
      stuck.open();
      await vi.advanceTimersByTimeAsync(0);
    }
  },
);

it("T16: retiring a stuck lane leaves an in-flight call of another org on its original peer", async () => {
  vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
  const shared = new IsolatedExtensionQuota(() => ({
    ...STANDARD_CAPACITY,
    servingLanes: 2,
    maxLanesPerGroup: 1,
  }));
  const lanes = await start(shared);
  const controller = new AbortController();
  const blocked = gate(),
    respond = gate();
  const targets = new Map<string, IsolatedRpcPeer>();
  handle = async (call, peer) => {
    targets.set(call.callback, peer);
    if (call.callback === "other-org") {
      await respond.promise;
      return "preserved";
    }
    await blocked.promise;
    return "late";
  };
  const a = observe(
    lanes.invoke("device-provider.exec", [], { ...exec, signal: controller.signal }),
  );
  const b = observe(lanes.invoke("other-org", [], { ...base, orgId: "b" }));
  try {
    await vi.advanceTimersByTimeAsync(0);
    const first = targets.get("device-provider.exec"),
      second = targets.get("other-org");
    if (!first || !second) throw Error("Both org calls must be running");
    expect(first).not.toBe(second);
    controller.abort();
    await vi.advanceTimersByTimeAsync(CANCELLATION_GRACE_MS);
    expect(first.closed).toBe(true);
    expect(second.closed).toBe(false);
    expect(await a).toBe("cancelled");
    respond.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(await b).toBe("preserved");
    expect(seen.filter((call) => call.callback === "other-org")).toHaveLength(1);
  } finally {
    blocked.open();
    respond.open();
    await vi.advanceTimersByTimeAsync(0);
  }
});

it("T16: releasing a sandbox does not replenish the serving start budget", () => {
  vi.useFakeTimers({ toFake: ["performance"] });
  const shared = new IsolatedExtensionQuota(() => ({
    ...STANDARD_CAPACITY,
    servingLanes: 1,
    startsPerSecond: 2,
  }));
  for (let i = 0; i < 2; i++) {
    const lease = shared.process("serving");
    if (!lease) throw Error("Missing burst token");
    lease.release();
  }
  expect(shared.process("serving")).toBeUndefined();
  vi.advanceTimersByTime(499);
  expect(shared.process("serving")).toBeUndefined();
  vi.advanceTimersByTime(1);
  const next = shared.process("serving");
  expect(next).toBeDefined();
  next?.release();
});

it("T16: discards a successful reply already on the wire when cancellation wins", async () => {
  const request = new PassThrough();
  const response = new PassThrough();
  const peer = new IsolatedRpcPeer(request, response, { handle: async () => "late success" });
  const delivered = new PassThrough();
  const host = new IsolatedRpcPeer(delivered, request);
  const controller = new AbortController();
  try {
    response.pause();
    const readable = new Promise<void>((resolve) => response.once("readable", resolve));
    const result = observe(
      host.call("held", {}, { signal: controller.signal, cancelGraceMs: CANCELLATION_GRACE_MS }),
    );
    await readable;
    controller.abort();
    response.pipe(delivered);
    expect(await result).toBe("cancelled");
    expect(await host.call("next", {})).toBe("late success");
  } finally {
    host.close();
    peer.close();
  }
});
