import { DEVICE_PROVIDER_EXTENSION_POINT, type DeviceProvider } from "@capybara-hq/plugin-sdk";
import { expect, it, vi } from "vitest";
import { markIsolatedPoint } from "../../src/extensions/isolated/cold-start.js";
import { invokeIsolatedDevice } from "../../src/extensions/isolated/revision.js";
import { accountAuthority } from "../../src/sandbox/device-call-authority.js";
import { DeviceReports } from "../../src/sandbox/device-reports.js";
import { installIsolatedDeviceCalls } from "../../src/sandbox/isolated-device-calls.js";
import type { SandboxLease } from "../../src/sandbox/leases.js";
import { DeviceProviders } from "../../src/sandbox/providers.js";

vi.mock("../../src/dial-in/relay.js", async (original) => ({
  ...(await original<typeof import("../../src/dial-in/relay.js")>()),
  requireDeviceFixture: vi.fn(),
}));
vi.mock("../../src/extensions/isolated/revision.js", async (original) => ({
  ...(await original<typeof import("../../src/extensions/isolated/revision.js")>()),
  invokeIsolatedDevice: vi.fn(),
}));

const ref = { deviceId: "d7", orgId: "o7", handle: null };
const plugin = "device-local";
const narrow = {
  revision: "restricted",
  description: { en: "Project only" },
  home: null,
  limits: [],
  reset: false,
};

function fixture() {
  const signal = new AbortController().signal;
  const release = vi.fn();
  const lease = {
    deviceId: ref.deviceId,
    token: "holder",
    signal,
    release,
    kind: "shared",
    renew: vi.fn(),
    downgrade: vi.fn(),
  } satisfies SandboxLease;
  const tryShared = vi.fn<() => Promise<SandboxLease | null>>().mockResolvedValue(lease);
  const holderLive = vi.fn(async () => true);
  const unbound = vi.fn(async () => {
    throw new Error("unbound report");
  });
  const impl = markIsolatedPoint({ report: unbound } as unknown as DeviceProvider, "rev7");
  const providers = new DeviceProviders({
    list: () => [{ plugin, version: "1", capability: DEVICE_PROVIDER_EXTENSION_POINT, impl }],
  } as never);
  const relay = {
    capture: async () => ({
      gateway: { orgId: ref.orgId, instanceId: ref.deviceId },
      deadline: performance.now() + 60000,
      signal,
      check: async () => {},
      dispose: () => {},
    }),
  };
  providers.installIsolatedForTest(
    installIsolatedDeviceCalls({} as never, {} as never, relay as never, { holderLive }),
  );
  const invoke = vi
    .mocked(invokeIsolatedDevice)
    .mockReset()
    .mockImplementation(async (_point, bound) => {
      await bound.check();
      return narrow;
    });
  let report = { ...narrow, revision: "wide", reset: true };
  const query = {
    selectFrom: () => query,
    innerJoin: () => query,
    select: () => query,
    where: () => query,
    forNoKeyUpdate: () => query,
    executeTakeFirst: async () => ({ org_id: ref.orgId, handle: null, report }),
    updateTable: () => query,
    set: (row: { report: string }) => ({
      where() {
        return this;
      },
      execute: async () => {
        report = JSON.parse(row.report);
      },
    }),
  };
  const publishLocked = vi.fn();
  const reports = new DeviceReports(
    query as never,
    { run: (fn: () => unknown) => fn() } as never,
    { lease: vi.fn() },
    { warn: vi.fn() },
    { lock: vi.fn(), publishLocked },
    providers,
    { tryShared, holderLive },
  );
  const entry = providers.forDevice(plugin);
  if (!entry) throw new Error("Missing device-local fixture");
  return {
    reports,
    providers,
    entry,
    signal,
    lease,
    release,
    tryShared,
    holderLive,
    invoke,
    unbound,
    publishLocked,
  };
}

it.each(["changed", "refresh", "lifecycle"])(
  "stores a narrower isolated report and publishes the device epoch on %s",
  async (path) => {
    const f = fixture();
    if (path === "changed") expect(await f.reports.changed(plugin, ref.deviceId)).toBe("bumped");
    else if (path === "refresh")
      expect(await f.reports.refresh(f.entry, ref, f.signal)).toEqual({ changed: true });
    else {
      const held = { ...f.lease, kind: "exclusive" as const };
      const actor = f.providers.bound(f.entry, {
        deviceId: ref.deviceId,
        lease: held,
        authority: accountAuthority({ accountId: "owner", conversationId: null }),
      });
      expect(await f.reports.refresh(actor, ref, f.signal, held)).toEqual({ changed: true });
    }
    expect(f.invoke.mock.calls[0]?.[1]).toMatchObject({
      method: "report",
      holder: "holder",
      principal: { kind: "worker" },
    });
    expect(await f.reports.read(ref.orgId, ref.deviceId)).toEqual(narrow);
    expect(f.publishLocked).toHaveBeenCalledWith(
      { deviceId: ref.deviceId, orgId: ref.orgId },
      "device",
      false,
      false,
    );
    expect(f.tryShared).toHaveBeenCalledTimes(path === "lifecycle" ? 0 : 1);
    expect(f.release).toHaveBeenCalledTimes(path === "lifecycle" ? 0 : 1);
  },
);

it("refuses a busy device without falling back to the unbound point", async () => {
  const f = fixture();
  f.tryShared.mockResolvedValue(null);
  await expect(f.reports.changed(plugin, ref.deviceId)).rejects.toThrow("busy");
  expect(f.unbound).not.toHaveBeenCalled();
  expect(f.invoke).not.toHaveBeenCalled();
  expect(f.publishLocked).not.toHaveBeenCalled();
});

it("discards a reply if the holder was lost during the call", async () => {
  const f = fixture();
  f.holderLive.mockResolvedValueOnce(true).mockResolvedValue(false);
  expect(await f.reports.refresh(f.entry, ref, f.signal)).toEqual({ changed: false });
  expect(f.invoke).toHaveBeenCalledOnce();
  expect((await f.reports.read(ref.orgId, ref.deviceId))?.revision).toBe("wide");
  expect(f.publishLocked).not.toHaveBeenCalled();
  expect(f.release).toHaveBeenCalledOnce();
});
