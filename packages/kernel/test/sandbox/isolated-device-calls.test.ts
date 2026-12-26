import {
  type DeviceProvider,
  type DeviceServiceSpec,
  type DeviceStream,
  deviceServiceFilesDigest,
} from "@capybara-hq/plugin-sdk";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ISOLATED_EXEC_CAPTURE_MS, ISOLATED_UNARY_CAPTURE_MS } from "../../src/dial-in/relay.js";
import { markIsolatedPoint } from "../../src/extensions/isolated/cold-start.js";
import { invokeIsolatedDevice } from "../../src/extensions/isolated/revision.js";
import { IsolatedRpcError } from "../../src/extensions/isolated/rpc-frame.js";
import type { KernelDb } from "../../src/infra/database/kernel-db.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import * as authorityModule from "../../src/sandbox/device-call-authority.js";
import {
  accountAuthority,
  conversationTargetAuthority,
  type DeviceCallAuthority,
  deletionNoticeAuthority,
  grantRotationAuthority,
  hostIntentAuthority,
  loopbackRefreshAuthority,
  networkDeliveryAuthority,
  WORKER_AUTHORITY,
} from "../../src/sandbox/device-call-authority.js";
import { installIsolatedDeviceCalls } from "../../src/sandbox/isolated-device-calls.js";
import type { DeviceCallScope } from "../../src/sandbox/isolated-device-seam.js";
import type { SandboxLease } from "../../src/sandbox/leases.js";
import type { BoundDeviceCall } from "../../src/sandbox/provider-dispatch.js";
import type { LocalGateway } from "../../src/sandbox/provider-transports/local.js";
import { mintStreamBinding, type StreamBinding } from "../../src/sandbox/stream-binding.js";

/**
 * The isolated device facade binds each call to the lease and authority its lease point passed
 * explicitly, and the three narrow owner entries act as the owner for their one method only
 * (PR2 rulings: no async-context principal, rows only, drop instead of a worker fallback).
 */

vi.mock("../../src/dial-in/relay.js", async (original) => ({
  ...(await original<typeof import("../../src/dial-in/relay.js")>()),
  requireDeviceFixture: vi.fn(),
}));
vi.mock("../../src/extensions/isolated/revision.js", async (original) => ({
  ...(await original<typeof import("../../src/extensions/isolated/revision.js")>()),
  invokeIsolatedDevice: vi.fn(async (_point: unknown, bound: BoundDeviceCall) => {
    await bound.check();
    return "ok";
  }),
}));

const invoke = vi.mocked(invokeIsolatedDevice);
const gateway = {
  orgId: "o7",
  instanceId: "d7",
  generation: "1",
  machineId: "m7",
  leaseGeneration: "lg",
  connectionId: "c7",
};
const relay = {
  capture: vi.fn(async () => ({
    gateway,
    deadline: performance.now() + 60_000,
    signal: new AbortController().signal,
    check: async () => {},
    dispose: () => {},
  })),
  answerMarginMs: vi.fn(() => 30_000),
};
const holderLive = vi.fn(async () => true);
const lease = { deviceId: "d7", token: "t7", signal: new AbortController().signal } as SandboxLease;
const h = { id: "d7" };
const signal = () => new AbortController().signal;

function point(): DeviceProvider {
  const fn = () => vi.fn();
  return markIsolatedPoint(
    {
      declarations: {
        owner: true,
        outsideSandbox: false,
        privateHosts: false,
        egressAllowlist: false,
        hostServices: true,
      },
      exec: fn(),
      serviceStatus: fn(),
      serviceRequest: fn(),
      ensureService: fn(),
      syncServiceNetwork: fn(),
      openStream: fn(),
      stopService: fn(),
    } as unknown as DeviceProvider,
    "rev7",
  );
}

// the device's authority (`SandboxService.deviceLimits`): service ensures stay within it (G2a c')
const ownerRules = { writeRoots: [], privateHosts: [], publicNetwork: "open" } as const;
const deviceLimits = async () => ({
  cpu: 2,
  memoryMb: 2048,
  diskMb: 10240,
  maxCommandSeconds: 600,
  mode: "auto" as const,
  network: { kind: "open-public" as const, hosts: [] },
});
const wrap = installIsolatedDeviceCalls(
  {} as KernelDb,
  {} as never,
  relay as never,
  { holderLive } as never,
  undefined,
  deviceLimits,
);
const facade = (authority: DeviceCallAuthority, scope: Partial<DeviceCallScope> = {}) =>
  wrap("device-local", point(), { deviceId: "d7", lease, authority, ...scope });
const principal = () => (invoke.mock.calls.at(-1)?.[1] as BoundDeviceCall | undefined)?.principal;
const opened = { close: vi.fn(), closed: new Promise(() => {}) } as unknown as DeviceStream;
const openLocal = vi.fn(async (..._args: unknown[]) => opened);
const streamWrap = installIsolatedDeviceCalls(
  {} as KernelDb,
  {} as never,
  relay as never,
  { holderLive } as never,
  openLocal,
  deviceLimits,
);
const streamFacade = (authority: DeviceCallAuthority, scope: Partial<DeviceCallScope> = {}) =>
  streamWrap("device-local", point(), { deviceId: "d7", lease, authority, ...scope });
const holdLive = vi.fn(async () => true);
const connectionLive = vi.fn(() => true);
const binding = (fields: Partial<StreamBinding> = {}) =>
  mintStreamBinding({
    ticketHash: "h".repeat(64),
    orgId: "o7",
    accountId: "a7",
    conversationId: "c7",
    rootConversationId: "c7",
    deviceId: "d7",
    provider: "device-local",
    service: "demo.echo",
    holdToken: "t7",
    connectionId: "c7",
    expiresAt: performance.now() + 15 * 60_000,
    maxBytes: 1024,
    holdLive,
    connectionLive,
    ...fields,
  });
const viewer = accountAuthority({ accountId: "a7", conversationId: "c7" });
const open = (p: DeviceProvider, service = "demo.echo") => p.openStream?.(h, { service }, signal());
/** The gateway the facade handed the bound call (its one stream open). */
const boundGateway = () =>
  (invoke.mock.calls.at(-1)?.[3] as { gateway: LocalGateway } | undefined)?.gateway;
const owner = { kind: "account", accountId: "a7", conversationId: null } as const;

/** A kernel row reader: each `selectFrom(table)` chain resolves to that table's row. */
function rows(byTable: Record<string, unknown>) {
  const db = {
    get db() {
      return db;
    },
    selectFrom(table: string) {
      const key = table.split(" ")[0] as string;
      const q: unknown = new Proxy(
        {},
        { get: (_, prop) => (prop === "executeTakeFirst" ? async () => byTable[key] : () => q) },
      );
      return q;
    },
  };
  return db as unknown as KernelDb;
}
const device = { owner: "a7", provider: "device-local" };

async function refused(run: () => Promise<unknown> | unknown) {
  await expect((async () => run())()).rejects.toBeInstanceOf(IsolatedRpcError);
}

beforeEach(() => {
  invoke.mockClear();
  holderLive.mockClear();
  holdLive.mockReset().mockResolvedValue(true);
  connectionLive.mockReset().mockReturnValue(true);
  openLocal.mockClear();
  relay.capture.mockClear();
});

describe("explicit authority", () => {
  it("acts as the worker or as the acting account it was handed", async () => {
    await facade(WORKER_AUTHORITY).serviceStatus?.(h, "demo.echo", signal());
    expect(principal()).toEqual({ kind: "worker" });
    await facade(accountAuthority({ accountId: "a7", conversationId: "c7" })).serviceStatus?.(
      h,
      "demo.echo",
      signal(),
    );
    expect(principal()).toEqual({ kind: "account", accountId: "a7", conversationId: "c7" });
  });

  it("refuses an authority this kernel did not mint and a lease for another device", async () => {
    await refused(() => facade({} as DeviceCallAuthority));
    // copies and look-alikes of a minted one are new identities: never the minted grant
    await refused(() => facade(structuredClone(WORKER_AUTHORITY)));
    await refused(() => facade(Object.create(WORKER_AUTHORITY) as DeviceCallAuthority));
    await refused(() => facade(new Proxy(WORKER_AUTHORITY, {})));
    await refused(() => facade({ ...WORKER_AUTHORITY }));
    // a missing authority is refused, never defaulted to the worker
    await refused(() => facade(undefined as unknown as DeviceCallAuthority));
    await refused(() => facade(WORKER_AUTHORITY, { deviceId: "d8" }));
    expect(invoke).not.toHaveBeenCalled();
  });

  it("never opens an unbound stream through the facade", async () => {
    await refused(() =>
      facade(accountAuthority({ accountId: "a7", conversationId: "c7" })).openStream?.(
        h,
        { service: "demo.echo" },
        signal(),
      ),
    );
    // an installation with a stream opener still refuses a scope without a binding
    await refused(() =>
      streamFacade(accountAuthority({ accountId: "a7", conversationId: "c7" })).openStream?.(
        h,
        { service: "demo.echo" },
        signal(),
      ),
    );
    expect(invoke).not.toHaveBeenCalled();
  });

  it("refuses at the call check once the lease's holder is gone", async () => {
    holderLive.mockResolvedValueOnce(false);
    await refused(() => facade(WORKER_AUTHORITY).serviceStatus?.(h, "demo.echo", signal()));
  });
});

describe("bound streams (5.3a)", () => {
  it("opens a stream bound to its viewer's binding, through a stream capture", async () => {
    const b = binding();
    await open(streamFacade(viewer, { stream: b }));
    expect(relay.capture).toHaveBeenCalledTimes(1);
    const [deviceId, op, ms, bound] = relay.capture.mock.calls[0] as unknown[];
    expect(deviceId).toBe("d7");
    expect(op).toEqual({ stream: "demo.echo" });
    expect(bound).toBe(b);
    // the binding's own lifetime, never the unary 60 s
    expect(ms as number).toBeGreaterThan(15 * 60_000);
    const call = invoke.mock.calls.at(-1)?.[1] as BoundDeviceCall;
    expect(call.stream).toBe(b);
    expect(call.principal).toEqual({ kind: "account", accountId: "a7", conversationId: "c7" });
    // the bound call's check reads the hold and the connection, never the holder records
    expect(holdLive).toHaveBeenCalled();
    expect(connectionLive).toHaveBeenCalled();
    expect(holderLive).not.toHaveBeenCalled();
  });

  it("refuses a binding for another service, device, provider, hold or account", async () => {
    await refused(() => open(streamFacade(viewer, { stream: binding() }), "demo.other"));
    for (const fields of [
      { deviceId: "d8" },
      { provider: "device-docker" },
      { holdToken: "t8" },
      { accountId: "a8" },
    ])
      await refused(() => open(streamFacade(viewer, { stream: binding(fields) })));
    // never as the worker or under a narrow entry, only the binding's own account
    await refused(() => open(streamFacade(WORKER_AUTHORITY, { stream: binding() })));
    expect(invoke).not.toHaveBeenCalled();
    expect(relay.capture).not.toHaveBeenCalled();
  });

  it("opens once per binding and never for a copy or a look-alike", async () => {
    const b = binding();
    await open(streamFacade(viewer, { stream: b }));
    // the same binding again, in the same or another scope
    await refused(() => open(streamFacade(viewer, { stream: b })));
    for (const forged of [
      { ...binding() },
      structuredClone({ ...binding(), holdLive: undefined, connectionLive: undefined }),
      Object.create(binding()),
    ])
      await refused(() => open(streamFacade(viewer, { stream: forged as StreamBinding })));
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it("refuses an expired binding before any capture", async () => {
    await refused(() =>
      open(streamFacade(viewer, { stream: binding({ expiresAt: performance.now() - 1 }) })),
    );
    await refused(() =>
      open(streamFacade(viewer, { stream: binding({ expiresAt: performance.now() }) })),
    );
    expect(relay.capture).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalled();
  });

  it("a refused open still spends its binding", async () => {
    const b = binding();
    await refused(() => open(streamFacade(viewer, { stream: b }), "demo.other"));
    await refused(() => open(streamFacade(viewer, { stream: b })));
    expect(invoke).not.toHaveBeenCalled();
  });

  it("fails closed when the hold is gone, its read fails or the connection changed", async () => {
    holdLive.mockResolvedValueOnce(false);
    await refused(() => open(streamFacade(viewer, { stream: binding() })));
    holdLive.mockRejectedValueOnce(new Error("redis down"));
    await refused(() => open(streamFacade(viewer, { stream: binding() })));
    connectionLive.mockReturnValueOnce(false);
    await refused(() => open(streamFacade(viewer, { stream: binding() })));
  });

  it("opens the machine stream once, on the binding's device, service and connection", async () => {
    const b = binding();
    await open(streamFacade(viewer, { stream: b }));
    const g = boundGateway();
    const opener = g?.openStream;
    if (!opener) throw new Error("expected the bound gateway's open");
    await refused(() =>
      opener("d8", { service: "demo.echo" }, { signal: signal(), expectedConnectionId: "c7" }),
    );
    // the one open is spent even by a refused attempt
    await refused(() =>
      opener("d7", { service: "demo.echo" }, { signal: signal(), expectedConnectionId: "c7" }),
    );
    expect(openLocal).not.toHaveBeenCalled();

    await open(streamFacade(viewer, { stream: binding() }));
    const next = boundGateway()?.openStream;
    if (!next) throw new Error("expected the bound gateway's open");
    for (const [target, cid] of [
      [{ service: "demo.other" }, "c7"],
      [{ service: "demo.echo", extra: 1 }, "c7"],
    ] as const) {
      await open(streamFacade(viewer, { stream: binding() }));
      const o = boundGateway()?.openStream;
      if (!o) throw new Error("expected the bound gateway's open");
      await refused(() => o("d7", target, { signal: signal(), expectedConnectionId: cid }));
    }
    await open(streamFacade(viewer, { stream: binding() }));
    const wrongConnection = boundGateway()?.openStream;
    if (!wrongConnection) throw new Error("expected the bound gateway's open");
    await refused(() =>
      wrongConnection(
        "d7",
        { service: "demo.echo" },
        { signal: signal(), expectedConnectionId: "c8" },
      ),
    );
    expect(openLocal).not.toHaveBeenCalled();
    await expect(
      next("d7", { service: "demo.echo" }, { signal: signal(), expectedConnectionId: "c7" }),
    ).resolves.toBe(opened);
    expect(openLocal).toHaveBeenCalledTimes(1);
    expect(openLocal.mock.calls[0]?.slice(0, 2)).toEqual(["d7", { service: "demo.echo" }]);
    expect(openLocal.mock.calls[0]?.[3]).toBe("c7");
  });

  it("refuses every bound open when the installation has no stream opener", async () => {
    await refused(() => open(facade(viewer, { stream: binding() })));
    expect(invoke).not.toHaveBeenCalled();
  });
});

describe("exec capture (PR2b)", () => {
  const exec = (timeoutMs: number) =>
    facade(accountAuthority({ accountId: "a7", conversationId: "c7" })).exec(
      h,
      {
        command: "sleep 3600",
        cwd: "/w",
        env: {},
        timeoutMs,
        maxOutputBytes: 4096,
        tag: "01d1a949-e568-7000-8000-000000000008",
        actor: { accountId: "a7", conversationId: "c7" },
        authoritySource: "auto",
        rules: ownerRules,
      } as never,
      signal(),
    );
  const captured = () => (relay.capture.mock.calls.at(-1) as unknown[] | undefined)?.[2];
  const io = () => (invoke.mock.calls.at(-1)?.[3] as { timeoutMs?: number } | undefined)?.timeoutMs;
  it("gives an exec its command's own bound, the answer margin and room for the lane", async () => {
    await exec(600_000);
    expect(captured()).toBe(600_000 + 30_000 + 30_000);
    expect(io()).toBe(600_000 + 30_000 + 30_000);
  });
  it("never less than one unary request, never more than the leased bound", async () => {
    // a short command under a short answer margin still gets one unary request
    relay.answerMarginMs.mockReturnValueOnce(10_000);
    await exec(5000);
    expect(captured()).toBe(ISOLATED_UNARY_CAPTURE_MS);
    await exec(25 * 60 * 60 * 1000);
    expect(captured()).toBe(ISOLATED_EXEC_CAPTURE_MS);
  });
  it("leaves the other methods' captures as they were", async () => {
    await facade(WORKER_AUTHORITY).serviceStatus?.(h, "demo.echo", signal());
    expect(captured()).toBe(30_000);
  });
});

describe("narrow owner entries", () => {
  it("export no generic way to act as the owner", () => {
    // Only the seven row-reading entries mint an owner authority; the rest is the worker, an
    // acting account (its callers pinned by device-call-authority-callers.test.ts), and the read
    // side the isolated host uses.
    expect(Object.keys(authorityModule).sort()).toEqual(
      [
        "CONVERSATION_TARGET_METHODS",
        "NARROW_ENTRY_METHODS",
        "WORKER_AUTHORITY",
        "accountAuthority",
        "authorityGrant",
        "conversationTargetAuthority",
        "deletionNoticeAuthority",
        "grantRotationAuthority",
        "hostIntentAuthority",
        "loopbackRefreshAuthority",
        "narrowEntryOf",
        "networkDeliveryAuthority",
        "operationReconcileAuthority",
      ].sort(),
    );
    expect(authorityModule.NARROW_ENTRY_METHODS).toEqual({
      deletionNotice: ["serviceRequest"],
      loopbackRefresh: ["ensureService"],
      networkDelivery: ["syncServiceNetwork"],
      grantRotation: ["ensureService", "createFileSystem", "create", "resume"],
      hostIntent: ["ensureService", "createFileSystem", "create", "resume"],
      conversationTarget: [
        "ensureService",
        "serviceRequest",
        "createFileSystem",
        "create",
        "resume",
      ],
      operationReconcile: ["backgroundStatus"],
    });
    expect(authorityModule.CONVERSATION_TARGET_METHODS).toEqual({
      start: ["ensureService", "serviceRequest", "createFileSystem", "create", "resume"],
      send: ["ensureService", "serviceRequest", "createFileSystem", "create", "resume"],
      answer: ["ensureService", "serviceRequest", "createFileSystem", "create", "resume"],
      stop: ["serviceRequest"],
      deleted: ["serviceRequest"],
    });
  });

  it.each([
    [5000, 65000],
    [90000, 150000],
    [600000, 660000],
  ])(
    "captures a %i ms service request with room for queue and answer",
    async (timeoutMs, budget) => {
      const authority = await deletionNoticeAuthority(
        rows({ devices: device, conversations: { account_id: "a7" } }),
        { orgId: "o7", deviceId: "d7", conversationId: "c7" },
      );
      if (!authority) throw new Error("expected an authority");
      await facade(authority).serviceRequest?.(h, "demo.echo", new Uint8Array(), {
        timeoutMs,
        signal: signal(),
      });
      expect(relay.capture.mock.calls.at(-1)?.at(2)).toBe(budget);
      expect(invoke.mock.calls.at(-1)?.[3]?.timeoutMs).toBe(budget);
    },
  );

  it("the deletion notice acts as the owner for its request only", async () => {
    const authority = await deletionNoticeAuthority(
      rows({ devices: device, conversations: { account_id: "a7" } }),
      { orgId: "o7", deviceId: "d7", conversationId: "c7" },
    );
    if (!authority) throw new Error("expected an authority");
    const p = facade(authority);
    await p.serviceStatus?.(h, "demo.echo", signal());
    expect(principal()).toEqual({ kind: "worker" });
    await p.serviceRequest?.(h, "demo.echo", new Uint8Array(), {
      timeoutMs: 5000,
      signal: signal(),
    });
    expect(principal()).toEqual({ ...owner, conversationId: "c7" });
    // any other owner-only method is refused outright, never tried as the worker
    await refused(() =>
      p.ensureService?.(
        h,
        { name: "demo.echo", runtime: "node", entry: "", args: [], files: {} },
        { ifRunning: true, rules: ownerRules as never },
        signal(),
      ),
    );
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["the device has no live owner", { conversations: { account_id: "a7" } }],
    [
      "the conversation belongs to another account",
      { devices: device, conversations: { account_id: "b7" } },
    ],
    [
      "the device has no provider",
      { devices: { ...device, provider: null }, conversations: { account_id: "a7" } },
    ],
  ])("drops the deletion notice when %s", async (_, byTable) => {
    expect(
      await deletionNoticeAuthority(rows(byTable), {
        orgId: "o7",
        deviceId: "d7",
        conversationId: "c7",
      }),
    ).toBeNull();
  });

  // a narrow entry runs in its job's org scope, as the relay capture requires
  it("the loopback refresh only reapplies a running service, as the owner", () =>
    withOrgScope("o7", async () => {
      const authority = await loopbackRefreshAuthority(rows({ devices: device }), {
        orgId: "o7",
        deviceId: "d7",
      });
      if (!authority) throw new Error("expected an authority");
      const p = facade(authority);
      const spec: DeviceServiceSpec = {
        name: "demo.echo",
        runtime: "node",
        entry: "",
        args: [],
        files: {},
      };
      await p.ensureService?.(h, spec, { ifRunning: true, rules: ownerRules as never }, signal());
      expect(principal()).toEqual(owner);
      await refused(() => p.ensureService?.(h, spec, { rules: ownerRules as never }, signal()));
      expect(invoke).toHaveBeenCalledOnce();
    }));

  it("the network delivery acts as the owner for the sync only", async () => {
    const authority = await networkDeliveryAuthority(rows({ devices: device }), {
      orgId: "o7",
      deviceId: "d7",
    });
    if (!authority) throw new Error("expected an authority");
    const p = facade(authority);
    const snapshot = { service: "demo.echo", epoch: "e7", revision: 1, expiresAt: 1, scopes: [] };
    await p.syncServiceNetwork?.(h, snapshot as never, signal());
    expect(principal()).toEqual(owner);
    await refused(() =>
      p.serviceRequest?.(h, "demo.echo", new Uint8Array(), { timeoutMs: 5000, signal: signal() }),
    );
    // a worker method under it still runs as the worker
    await p.serviceStatus?.(h, "demo.echo", signal());
    expect(principal()).toEqual({ kind: "worker" });
  });

  it("refuses a narrow entry of another org", async () => {
    const authority = await networkDeliveryAuthority(rows({ devices: device }), {
      orgId: "o8",
      deviceId: "d7",
    });
    if (!authority) throw new Error("expected an authority");
    const snapshot = { service: "demo.echo", epoch: "e7", revision: 1, expiresAt: 1, scopes: [] };
    await refused(() => facade(authority).syncServiceNetwork?.(h, snapshot as never, signal()));
    expect(invoke).not.toHaveBeenCalled();
  });

  it("refuses a narrow entry on another device or provider", async () => {
    const authority = await networkDeliveryAuthority(rows({ devices: device }), {
      orgId: "o7",
      deviceId: "d8",
    });
    if (!authority) throw new Error("expected an authority");
    const snapshot = { service: "demo.echo", epoch: "e7", revision: 1, expiresAt: 1, scopes: [] };
    await refused(() => facade(authority).syncServiceNetwork?.(h, snapshot as never, signal()));
    const local = await networkDeliveryAuthority(
      rows({ devices: { ...device, provider: "device-docker" } }),
      { orgId: "o7", deviceId: "d7" },
    );
    if (!local) throw new Error("expected an authority");
    await refused(() => facade(local).syncServiceNetwork?.(h, snapshot as never, signal()));
    expect(invoke).not.toHaveBeenCalled();
  });

  it("ends the owner call when the rows change after the entry read them", async () => {
    const byTable: Record<string, unknown> = { devices: device };
    const authority = await loopbackRefreshAuthority(rows(byTable), {
      orgId: "o7",
      deviceId: "d7",
    });
    if (!authority) throw new Error("expected an authority");
    // the owner was disabled or removed meanwhile: the live re-read finds no owner
    delete byTable.devices;
    const spec: DeviceServiceSpec = {
      name: "demo.echo",
      runtime: "node",
      entry: "",
      args: [],
      files: {},
    };
    await refused(() =>
      facade(authority).ensureService?.(
        h,
        spec,
        { ifRunning: true, rules: ownerRules as never },
        signal(),
      ),
    );
  });

  const files = { "main.js": new TextEncoder().encode("ok") };
  const spec = (over: Partial<DeviceServiceSpec> = {}): DeviceServiceSpec => ({
    name: "local-agents.daemon",
    runtime: "node",
    entry: "main.js",
    args: [],
    files,
    host: true,
    ...over,
  });
  const recorded = { service: "local-agents.daemon", digest: deviceServiceFilesDigest(files) };
  const rules = { rules: ownerRules as never };

  // a narrow entry runs in its job's org scope, as the relay capture requires
  it("a grant rotation starts only the recorded spec, as the owner", () =>
    withOrgScope("o7", async () => {
      const placement = {
        account_id: "a7",
        placement_id: "p7",
        rotation_from: null,
        status: "retired",
        install_dispatched_at: new Date(),
        spec: recorded,
        next_spec: null,
      };
      const authority = await grantRotationAuthority(
        rows({ devices: device, device_service_placements: placement }),
        {
          orgId: "o7",
          deviceId: "d7",
          extension: "local-agents",
          service: "daemon",
          placementId: "p7",
          spec: recorded,
        },
      );
      if (!authority) throw new Error("expected an authority");
      const p = facade(authority);
      await p.ensureService?.(h, spec(), rules, signal());
      expect(principal()).toEqual(owner);
      // other files or another service: refused, never started
      await refused(() =>
        p.ensureService?.(h, spec({ files: { "main.js": new Uint8Array([1]) } }), rules, signal()),
      );
      await refused(() =>
        p.ensureService?.(h, spec({ name: "local-agents.other" }), rules, signal()),
      );
      expect(invoke).toHaveBeenCalledOnce();
    }));

  it.each([
    ["the placement belongs to another account", { account_id: "b7" }],
    ["the placement was stopped, not retired", { status: "stopped" }],
    ["the placement was replaced by another rotation", { placement_id: "p8" }],
    ["the recorded spec differs", { spec: { ...recorded, digest: "other" } }],
  ])("drops the grant rotation when %s", async (_, change) => {
    const placement = {
      account_id: "a7",
      placement_id: "p7",
      rotation_from: null,
      status: "retired",
      install_dispatched_at: new Date(),
      spec: recorded,
      next_spec: null,
      ...change,
    };
    expect(
      await grantRotationAuthority(
        rows({ devices: device, device_service_placements: placement }),
        {
          orgId: "o7",
          deviceId: "d7",
          extension: "local-agents",
          service: "daemon",
          placementId: "p7",
          spec: recorded,
        },
      ),
    ).toBeNull();
  });

  // a narrow entry runs in its job's org scope, as the relay capture requires
  it("a conversation target reaches only its own plugin's services, by its call kind", () =>
    withOrgScope("o7", async () => {
      const conversation = {
        account_id: "a7",
        device_id: "d7",
        external: { extension: "local-agents" },
        deleted_at: null,
      };
      const of = (call: "send" | "stop") =>
        conversationTargetAuthority(rows({ devices: device, conversations: conversation }), {
          orgId: "o7",
          deviceId: "d7",
          conversationId: "c7",
          plugin: "local-agents",
          call,
        });
      const send = await of("send");
      if (!send) throw new Error("expected an authority");
      await facade(send).ensureService?.(h, spec(), rules, signal());
      expect(principal()).toEqual({ ...owner, conversationId: "c7" });
      await facade(send).serviceRequest?.(h, "local-agents.daemon", new Uint8Array(), {
        timeoutMs: 5000,
        signal: signal(),
      });
      expect(principal()).toEqual({ ...owner, conversationId: "c7" });
      // another plugin's service: refused
      await refused(() =>
        facade(send).serviceRequest?.(h, "browser.chrome", new Uint8Array(), {
          timeoutMs: 5000,
          signal: signal(),
        }),
      );
      // a stop call never starts anything
      const stop = await of("stop");
      if (!stop) throw new Error("expected an authority");
      await refused(() => facade(stop).ensureService?.(h, spec(), rules, signal()));
      const probe: DeviceServiceSpec = {
        name: "local-agents.agents",
        runtime: "node",
        entry: "",
        args: [],
        files: {},
      };
      await refused(() =>
        facade(stop).ensureService?.(h, probe, { ...rules, ifRunning: true }, signal()),
      );
      expect(invoke).toHaveBeenCalledTimes(2);
      await facade(stop).serviceStatus?.(h, probe.name, signal());
      expect(principal()).toEqual({ kind: "worker" });
      await facade(stop).serviceRequest?.(h, probe.name, new Uint8Array(), {
        timeoutMs: 5000,
        signal: signal(),
      });
      expect(principal()).toEqual({ ...owner, conversationId: "c7" });
    }));

  it.each([
    ["the conversation was deleted", { deleted_at: new Date() }],
    ["the conversation belongs to another account", { account_id: "b7" }],
    ["the conversation is another plugin's", { external: { extension: "other" } }],
    ["the conversation runs on another device", { device_id: "d8" }],
  ])("drops the conversation target call when %s", async (_, change) => {
    const conversation = {
      account_id: "a7",
      device_id: "d7",
      external: { extension: "local-agents" },
      deleted_at: null,
      ...change,
    };
    expect(
      await conversationTargetAuthority(rows({ devices: device, conversations: conversation }), {
        orgId: "o7",
        deviceId: "d7",
        conversationId: "c7",
        plugin: "local-agents",
        call: "send",
      }),
    ).toBeNull();
  });

  it("an approved start's authority needs its own claimed, allowed decision", async () => {
    const dispatchedAt = new Date();
    const decision = {
      account_id: "a7",
      decision: { actor: "a7", allow: true },
      scope: recorded,
      dispatched_at: dispatchedAt,
    };
    const intent = { orgId: "o7", deviceId: "d7", intentId: "i7", dispatchedAt, spec: recorded };
    // the consent read (`serverAllows`) finds no enrollment in this row fake: dropped
    expect(
      await hostIntentAuthority(rows({ devices: device, device_host_decisions: decision }), intent),
    ).toBeNull();
    for (const change of [
      { decision: { actor: "b7", allow: true } },
      { decision: { actor: "a7", allow: false } },
      { dispatched_at: new Date(dispatchedAt.getTime() + 1) },
      { scope: { ...recorded, digest: "other" } },
    ])
      expect(
        await hostIntentAuthority(
          rows({ devices: device, device_host_decisions: { ...decision, ...change } }),
          intent,
        ),
      ).toBeNull();
  });
});
