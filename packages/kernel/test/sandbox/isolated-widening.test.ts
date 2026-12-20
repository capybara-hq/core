import {
  type DeviceProvider,
  DeviceRequestNotSentError,
  SandboxScopeDeniedError,
} from "@capybara-hq/plugin-sdk";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { expectedWork, ONCE_SPENT_MESSAGE } from "../../src/dial-in/once-approval.js";
import { markIsolatedPoint } from "../../src/extensions/isolated/cold-start.js";
import { invokeIsolatedDevice } from "../../src/extensions/isolated/revision.js";
import { KernelDb } from "../../src/infra/database/kernel-db.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { accountAuthority, WORKER_AUTHORITY } from "../../src/sandbox/device-call-authority.js";
import { installBootDeviceCalls } from "../../src/sandbox/isolated-device-calls.js";
import { ISOLATED_WIDENING_MESSAGE } from "../../src/sandbox/isolated-widening.js";
import type { SandboxLease } from "../../src/sandbox/leases.js";
import type { DeviceLimits } from "../../src/sandbox/modes.js";
import type { BoundDeviceCall } from "../../src/sandbox/provider-dispatch.js";

/**
 * D2's resolution (5.3a gate G2a) on the production boot entry, `installBootDeviceCalls`, with no
 * test seam: an isolated device point never sends work that widens device access. Each refusal
 * happens before any capture, so no frame reaches the machine. The child is a stub; everything
 * between the lease point and the capture is the production facade.
 */

vi.mock("../../src/extensions/isolated/revision.js", async (original) => ({
  ...(await original<typeof import("../../src/extensions/isolated/revision.js")>()),
  invokeIsolatedDevice: vi.fn(async (_point: unknown, bound: BoundDeviceCall) => {
    await bound.check();
    return "ok";
  }),
}));

const invoke = vi.mocked(invokeIsolatedDevice);
const relay = {
  capture: vi.fn(async () => ({
    gateway: {
      orgId: "o7",
      instanceId: "d7",
      generation: "1",
      machineId: "m7",
      leaseGeneration: "lg",
      connectionId: "c7",
    },
    deadline: performance.now() + 60_000,
    signal: new AbortController().signal,
    check: async () => {},
    dispose: () => {},
  })),
  answerMarginMs: vi.fn(() => 30_000),
};
const lease = { deviceId: "d7", token: "t7", signal: new AbortController().signal } as SandboxLease;
const h = { id: "d7" };
const signal = () => new AbortController().signal;

/** The device's authority as `SandboxService.deviceLimits` reads it, settable per test. */
let authority: DeviceLimits;
const read = vi.fn(async (_device: { orgId: string; deviceId: string }) => authority);
// the production entry checks for the kernel's own database
const wrap = installBootDeviceCalls(
  Object.create(KernelDb.prototype) as KernelDb,
  relay as never,
  { holderLive: async () => true } as never,
  vi.fn() as never,
  read,
);

function point(owner: boolean): DeviceProvider {
  return markIsolatedPoint(
    {
      declarations: {
        owner,
        outsideSandbox: owner,
        privateHosts: !owner,
        egressAllowlist: !owner,
        hostServices: false,
      },
      create: vi.fn(),
      createFileSystem: vi.fn(),
      resume: vi.fn(),
      ensureService: vi.fn(),
      destroy: vi.fn(),
      exec: vi.fn(),
      startBackground: vi.fn(),
    } as unknown as DeviceProvider,
    "rev7",
  );
}
const facade = (owner = true) =>
  wrap("device-local", point(owner), {
    deviceId: "d7",
    lease,
    authority: accountAuthority({ accountId: "a7", conversationId: "c7" }),
  });

const limits = { cpu: 2, memoryMb: 2048, diskMb: 10240, maxCommandSeconds: 600 };
const ownerRules = { writeRoots: [], privateHosts: [], publicNetwork: "open" } as const;
const createArgs = (over: Record<string, unknown> = {}) => ({
  name: "d7",
  limits,
  rules: ownerRules,
  fileSystem: { id: "fs7" },
  fence: { generation: 1 },
  signal: signal(),
  ...over,
});
const create = (args: Record<string, unknown>, owner = true) =>
  withOrgScope("o7", () => facade(owner).create(args as never));
const tag = "01d1a949-e568-7000-8000-000000000008";
const actor = { accountId: "a7", conversationId: "c7" };
/** A complete owner request, as the kernel builds it (a background start has its fields). */
const execReq = (over: Record<string, unknown> = {}, m: "exec" | "startBackground" = "exec") => ({
  command: "true",
  cwd: "/w",
  env: {},
  timeoutMs: 5000,
  maxOutputBytes: 4096,
  tag,
  actor,
  authoritySource: "auto",
  rules: ownerRules,
  ...(m === "startBackground" && {
    background: {
      outputPath: "/w/.out",
      retainUntilMs: Date.now() + 3_600_000,
      taskId: "bt_abcdef",
    },
  }),
  ...over,
});
const opOf = (m: "exec" | "startBackground") => (m === "exec" ? "exec" : "backgroundStart");
const stated = () => (relay.capture.mock.calls[0] as unknown[] | undefined)?.[4];

/** Refused for widening, with no capture and nothing sent. */
async function refusedWithoutFrame(run: () => Promise<unknown>) {
  const error = await run().then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(SandboxScopeDeniedError);
  expect((error as Error).message).toBe(ISOLATED_WIDENING_MESSAGE);
  expect(relay.capture).not.toHaveBeenCalled();
  expect(invoke).not.toHaveBeenCalled();
}
async function admitted(run: () => Promise<unknown>) {
  await expect(run()).resolves.toBe("ok");
  expect(relay.capture).toHaveBeenCalledOnce();
  expect(invoke).toHaveBeenCalledOnce();
}

beforeEach(() => {
  vi.clearAllMocks();
  authority = { ...limits, mode: "auto", network: { kind: "open-public", hosts: [] } };
});

describe("exec and background start (G2a a, b)", () => {
  it.each(["exec", "startBackground"] as const)("refuses %s outside the sandbox", async (m) => {
    const req = execReq({ rules: { ...ownerRules, outsideSandbox: true } }, m);
    await refusedWithoutFrame(() => facade()[m]?.(h, req as never, signal()) as Promise<unknown>);
  });
  const once = { authoritySource: "once" };
  it.each(["exec", "startBackground"] as const)(
    "sends %s under a one-time approval bound to its command",
    async (m) => {
      const req = execReq(once, m);
      await admitted(() => facade()[m]?.(h, req as never, signal()) as Promise<unknown>);
      // the relay gets the machine body of this very request, which it requires the sent body
      // to equal and whose approval it binds and consumes once
      expect(stated()).toStrictEqual(expectedWork(opOf(m), req));
    },
  );
  it.each(["exec", "startBackground"] as const)(
    "refuses %s outside the sandbox even with a one-time approval",
    async (m) => {
      const req = execReq({ ...once, rules: { ...ownerRules, outsideSandbox: true } }, m);
      await refusedWithoutFrame(() => facade()[m]?.(h, req as never, signal()) as Promise<unknown>);
    },
  );
  it.each([
    ["no command tag", { tag: undefined }],
    ["no owner", { actor: undefined }],
  ])("refuses a one-time approval with %s", async (_why, over) => {
    await refusedWithoutFrame(() =>
      facade().exec(h, execReq({ ...once, ...over }) as never, signal()),
    );
  });
  it("refuses another approval source", async () => {
    const req = execReq({ authoritySource: "always" });
    await refusedWithoutFrame(() => facade().exec(h, req as never, signal()));
  });
  it("states a standing-grant exec's body too", async () => {
    const req = execReq();
    await admitted(() => facade().exec(h, req as never, signal()));
    expect(stated()).toStrictEqual(expectedWork("exec", req));
  });
  it("tells the caller to ask again when the approval was spent without the command running", async () => {
    for (const spent of [true, false]) {
      vi.clearAllMocks();
      const capture = relay.capture.getMockImplementation();
      relay.capture.mockImplementationOnce((async (...args: unknown[]) => ({
        ...(await (capture as (...a: unknown[]) => Promise<object>)(...args)),
        onceSpent: () => spent,
      })) as never);
      invoke.mockRejectedValueOnce(new DeviceRequestNotSentError("Isolated request refused"));
      const error = await facade()
        .exec(h, execReq(once) as never, signal())
        .catch((e: unknown) => e);
      if (spent) {
        expect(error).toBeInstanceOf(SandboxScopeDeniedError);
        expect((error as Error).message).toBe(ONCE_SPENT_MESSAGE);
      } else expect(error).toBeInstanceOf(DeviceRequestNotSentError);
    }
  });
  it("refuses an exec without rules", async () => {
    const { rules: _, ...req } = execReq();
    await refusedWithoutFrame(() => facade().exec(h, req as never, signal()));
  });
  it("sends an in-sandbox exec under the standing grant", async () => {
    await admitted(() => facade().exec(h, execReq({ authoritySource: "auto" }) as never, signal()));
  });
});

describe("create within the device's current authority (G2a c')", () => {
  it("sends the first create of a new device at its authority", async () => {
    await admitted(() => create(createArgs()));
    // the reference is read for this call, for this org and device
    expect(read).toHaveBeenCalledExactlyOnceWith({ orgId: "o7", deviceId: "d7" });
  });
  it("sends a narrower create", async () => {
    await admitted(() =>
      create(
        createArgs({ limits: { cpu: 1, memoryMb: 512, diskMb: 1024, maxCommandSeconds: 60 } }),
      ),
    );
  });
  it("sends a create again after a destroy, at the authority read then", async () => {
    await admitted(() => create(createArgs()));
    await wrap("device-local", point(true), {
      deviceId: "d7",
      lease,
      authority: WORKER_AUTHORITY,
    }).destroy(h, signal(), { generation: 1 } as never);
    vi.clearAllMocks();
    await admitted(() => create(createArgs()));
    expect(read).toHaveBeenCalledOnce();
  });
  it("refuses a stale wider create after an admin narrowing", async () => {
    // the create was computed before the narrowing; the authority it is checked against is now
    authority = { ...authority, cpu: 1, memoryMb: 1024 };
    await refusedWithoutFrame(() => create(createArgs()));
  });
  it.each([
    ["cpu", { limits: { ...limits, cpu: 3 } }],
    ["memory", { limits: { ...limits, memoryMb: 4096 } }],
    ["disk", { limits: { ...limits, diskMb: 20480 } }],
    ["command time", { limits: { ...limits, maxCommandSeconds: 601 } }],
    ["write roots", { rules: { ...ownerRules, writeRoots: ["/home/u"] } }],
    ["private hosts", { rules: { ...ownerRules, privateHosts: ["10.0.0.7"] } }],
    ["outside the sandbox", { rules: { ...ownerRules, outsideSandbox: true } }],
  ])("refuses a create wider on %s", async (_axis, over) => {
    await refusedWithoutFrame(() => create(createArgs(over)));
  });
  it("refuses a create wider on the network kind or hosts", async () => {
    // a provider that applies the network ceiling at create (not an owner device)
    authority = { ...authority, network: { kind: "allowlist", hosts: ["api.example.com"] } };
    const rules = (publicNetwork: unknown) => ({
      writeRoots: "instance",
      privateHosts: [],
      publicNetwork,
    });
    await admitted(() =>
      create(createArgs({ rules: rules({ allowlist: ["api.example.com"] }) }), false),
    );
    vi.clearAllMocks();
    await refusedWithoutFrame(() => create(createArgs({ rules: rules("open") }), false));
    await refusedWithoutFrame(() =>
      create(createArgs({ rules: rules({ allowlist: ["other.example.com"] }) }), false),
    );
  });
  it.each([
    ["the arguments", { extra: true }],
    ["the limits", { limits: { ...limits, gpu: 0 } }],
    ["the rules", { rules: { ...ownerRules, hostServices: true } }],
    ["the network", { rules: { ...ownerRules, publicNetwork: { allowlist: [], open: true } } }],
  ])("refuses an unknown field in %s", async (_where, over) => {
    await refusedWithoutFrame(() => create(createArgs(over)));
  });
  it("refuses a zero limit, which some engines read as unlimited", async () => {
    await refusedWithoutFrame(() => create(createArgs({ limits: { ...limits, diskMb: 0 } })));
  });
  it("refuses a one-time approval on a create, and a wider create whatever approved it", async () => {
    // a create carries no approval: the field is unknown, and no approval widens a create
    await refusedWithoutFrame(() => create(createArgs({ authoritySource: "once" })));
    await refusedWithoutFrame(() =>
      create(createArgs({ authoritySource: "once", limits: { ...limits, cpu: 4 } })),
    );
  });
  it("refuses a capture for another org than the authority was read under", async () => {
    const dispose = vi.fn();
    relay.capture.mockImplementationOnce(async () => ({
      gateway: {
        orgId: "o8",
        instanceId: "d7",
        generation: "1",
        machineId: "m7",
        leaseGeneration: "lg",
        connectionId: "c7",
      },
      deadline: performance.now() + 60_000,
      signal: new AbortController().signal,
      check: async () => {},
      dispose,
    }));
    await expect(create(createArgs())).rejects.toThrow();
    expect(dispose).toHaveBeenCalledOnce();
    expect(invoke).not.toHaveBeenCalled();
  });
  it("refuses a missing limit", async () => {
    const { cpu: _, ...partial } = limits;
    await refusedWithoutFrame(() => create(createArgs({ limits: partial })));
  });
  it("refuses when the authority cannot be read", async () => {
    read.mockRejectedValueOnce(new Error("connection reset"));
    await refusedWithoutFrame(() => create(createArgs()));
  });
});

// The other calls that carry limits or rules to the machine: each within the authority
// recomputed just before its capture, so a stale wider call after an admin narrowing refuses.
describe("resume, service ensure and file-system create within the authority (G2a c')", () => {
  const spec = { name: "demo.echo", runtime: "node", entry: "main.js", args: [], files: [] };
  const resume = (rules: unknown, extra: Record<string, unknown> = {}) =>
    withOrgScope("o7", () => facade(false).resume(h, { rules, ...extra } as never, signal()));
  const ensure = (rules: unknown, extra: Record<string, unknown> = {}) =>
    withOrgScope("o7", () =>
      facade(false).ensureService?.(h, spec as never, { rules, ...extra } as never, signal()),
    ) as Promise<unknown>;
  const createFs = (l: unknown, extra: Record<string, unknown> = {}) =>
    withOrgScope("o7", () =>
      facade(false).createFileSystem({
        name: "d7",
        limits: l,
        signal: signal(),
        ...extra,
      } as never),
    );
  const listed = (...hosts: string[]) => ({
    writeRoots: "instance",
    privateHosts: [],
    publicNetwork: { allowlist: hosts },
  });
  const narrowed = () => {
    // the admin narrows the network and the limits after the call was computed
    authority = {
      ...authority,
      cpu: 1,
      network: { kind: "allowlist", hosts: ["api.example.com"] },
    };
  };
  it("sends each at the current authority", async () => {
    narrowed();
    await admitted(() => resume(listed("api.example.com")));
    vi.clearAllMocks();
    await admitted(() => ensure(listed("api.example.com"), { ifRunning: true }));
    vi.clearAllMocks();
    await admitted(() => createFs({ ...limits, cpu: 1 }));
  });
  it("refuses a stale wider resume after an admin narrowing", async () => {
    narrowed();
    await refusedWithoutFrame(() => resume({ ...listed(), publicNetwork: "open" }));
    await refusedWithoutFrame(() => resume(listed("api.example.com", "other.example.com")));
  });
  it("refuses a stale wider service ensure after an admin narrowing", async () => {
    narrowed();
    await refusedWithoutFrame(() => ensure({ ...listed(), publicNetwork: "open" }));
    await refusedWithoutFrame(() => ensure({ ...listed("api.example.com"), outsideSandbox: true }));
  });
  it("refuses a stale wider file-system create after an admin narrowing", async () => {
    narrowed();
    await refusedWithoutFrame(() => createFs(limits));
    await refusedWithoutFrame(() => createFs({ ...limits, cpu: 1, diskMb: 0 }));
  });
  it("refuses an unknown field and an unreadable authority on each", async () => {
    await refusedWithoutFrame(() => resume(listed(), { extra: true }));
    await refusedWithoutFrame(() => ensure(listed(), { extra: true }));
    await refusedWithoutFrame(() => createFs(limits, { extra: true }));
    read.mockRejectedValueOnce(new Error("connection reset"));
    await refusedWithoutFrame(() => resume(listed()));
  });
});
