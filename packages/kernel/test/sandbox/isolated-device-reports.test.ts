import { DEVICE_PROVIDER_EXTENSION_POINT, type DeviceProvider } from "@capybara-hq/plugin-sdk";
import { expect, it, vi } from "vitest";
import { markIsolatedPoint } from "../../src/extensions/isolated/cold-start.js";
import { invokeIsolatedDevice } from "../../src/extensions/isolated/revision.js";
import { IsolatedRpcError } from "../../src/extensions/isolated/rpc-frame.js";
import { LockService } from "../../src/infra/lock/lock.service.js";
import { accountAuthority, WORKER_AUTHORITY } from "../../src/sandbox/device-call-authority.js";
import { DeviceReports } from "../../src/sandbox/device-reports.js";
import { installIsolatedDeviceCalls } from "../../src/sandbox/isolated-device-calls.js";
import { type SandboxLease, SandboxLeases } from "../../src/sandbox/leases.js";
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
  const lost = new AbortController();
  const warn = vi.fn();
  const release = vi.fn(async () => {});
  const lease = {
    deviceId: ref.deviceId,
    token: "holder",
    signal: lost.signal,
    release,
    kind: "shared",
    renew: vi.fn(),
    downgrade: vi.fn(),
  } satisfies SandboxLease;
  const tryShared = vi
    .fn<(deviceId: string, cap: number) => Promise<SandboxLease | null>>()
    .mockResolvedValue(lease);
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
  const readHandle = vi.fn(async () => ({ handle: { id: "before" } }));
  const afterRowLock = vi.fn(async () => {});
  const query = {
    selectFrom: () => query,
    innerJoin: () => query,
    select: (column: string) => (column === "handle" ? handleQuery : query),
    where: () => query,
    forNoKeyUpdate: () => ({
      executeTakeFirst: async () => {
        await afterRowLock();
        return { report };
      },
    }),
    executeTakeFirst: async () => ({ org_id: ref.orgId, report }),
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
  const handleQuery = { where: () => handleQuery, executeTakeFirst: readHandle };
  const publishLocked = vi.fn();
  const reports = new DeviceReports(
    query as never,
    { run: (fn: () => unknown) => fn() } as never,
    { lease: vi.fn() },
    { warn },
    { lock: vi.fn(), publishLocked },
    providers,
    { tryShared, holderLive, acquireShared: vi.fn() },
    { get: () => ({ sandbox: { maxConcurrentCommands: 3 } }) as never },
  );
  const entry = providers.forDevice(plugin);
  if (!entry) throw new Error("Missing device-local fixture");
  return {
    reports,
    readHandle,
    afterRowLock,
    lost,
    warn,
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

// Use the production lease and watchdog, with only Redis commands stubbed.
async function exclusive(evaluate = vi.fn(async () => 1)) {
  const redis = { eval: evaluate } as never;
  const log = { warn: vi.fn() } as never;
  const leases = new SandboxLeases(new LockService(redis, log), redis, log);
  const lease = await leases.tryExclusive(ref.deviceId);
  if (!lease) throw new Error("Missing exclusive fixture lease");
  return lease;
}

it.each(["changed", "refresh"])(
  "stores a narrower isolated report and publishes the device epoch on %s",
  async (path) => {
    const f = fixture();
    if (path === "changed") expect(await f.reports.changed(plugin, ref.deviceId)).toBe("bumped");
    else expect(await f.reports.refresh(f.entry, ref, f.signal)).toEqual({ changed: true });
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
    expect(f.tryShared).toHaveBeenCalledOnce();
    expect(f.release).toHaveBeenCalledOnce();
  },
);

it.each(["changed", "refresh"])(
  "refuses a busy device on %s without an unbound fallback",
  async (path) => {
    const f = fixture();
    f.tryShared.mockResolvedValue(null);
    if (path === "changed")
      await expect(f.reports.changed(plugin, ref.deviceId)).rejects.toThrow("busy");
    else expect(await f.reports.refresh(f.entry, ref, f.signal)).toEqual({ changed: false });
    expect(f.tryShared).toHaveBeenCalledOnce();
    expect(f.release).not.toHaveBeenCalled();
    expect(f.unbound).not.toHaveBeenCalled();
    expect(f.invoke).not.toHaveBeenCalled();
    expect(f.publishLocked).not.toHaveBeenCalled();
  },
);

it("discards a reply if the holder was lost during the call", async () => {
  const f = fixture();
  f.holderLive.mockResolvedValueOnce(true).mockResolvedValue(false);
  expect(await f.reports.refresh(f.entry, ref, f.signal)).toEqual({ changed: false });
  expect(f.invoke).toHaveBeenCalledOnce();
  expect((await f.reports.read(ref.orgId, ref.deviceId))?.revision).toBe("wide");
  expect(f.publishLocked).not.toHaveBeenCalled();
  expect(f.release).toHaveBeenCalledOnce();
});

it("borrows an exclusive lifecycle lease only for the worker report", async () => {
  const f = fixture();
  const held = await exclusive();
  const release = vi.spyOn(held, "release");
  try {
    const actor = f.providers.bound(f.entry, {
      deviceId: ref.deviceId,
      lease: held,
      authority: accountAuthority({ accountId: "owner", conversationId: null }),
    });
    expect(await f.reports.refresh(actor, ref, f.signal, held)).toEqual({ changed: true });
    expect(f.invoke.mock.calls[0]?.[1]).toMatchObject({
      method: "report",
      holder: held.token,
      principal: { kind: "worker" },
    });
    expect(f.publishLocked).toHaveBeenCalledOnce();
    expect(f.tryShared).not.toHaveBeenCalled();
    expect(release).not.toHaveBeenCalled();
    expect(
      f.providers.bound(actor, {
        deviceId: ref.deviceId,
        lease: held,
        authority: WORKER_AUTHORITY,
      }),
    ).toBe(actor);
  } finally {
    await held.release();
  }
});

it.each(["changed", "refresh"])(
  "commits %s before an exclusive refresh can replace its report",
  async (path) => {
    const f = fixture();
    const resumed = { ...narrow, revision: "resumed" };
    let beforeResume: string | undefined;
    // Run the waiting lifecycle writer at the first instant the shared holder lets it in.
    f.release.mockImplementationOnce(async () => {
      beforeResume = (await f.reports.read(ref.orgId, ref.deviceId))?.revision;
      const held = await exclusive();
      try {
        f.invoke.mockImplementationOnce(async (_point, bound) => {
          await bound.check();
          return resumed;
        });
        await f.reports.refresh(f.entry, ref, f.signal, held);
      } finally {
        await held.release();
      }
    });
    if (path === "changed") await f.reports.changed(plugin, ref.deviceId);
    else await f.reports.refresh(f.entry, ref, f.signal);
    expect(beforeResume).toBe(narrow.revision);
    expect(await f.reports.read(ref.orgId, ref.deviceId)).toEqual(resumed);
    expect(f.publishLocked).toHaveBeenCalledTimes(2);
  },
);

it("ends an in-flight report when the lease aborts even if the provider ignores cancellation", async () => {
  const f = fixture();
  const lost = new Error("lost lease");
  f.invoke.mockImplementationOnce(async (_point, bound) => {
    await bound.check();
    f.lost.abort(lost);
    return narrow;
  });
  await expect(f.reports.changed(plugin, ref.deviceId)).rejects.toBe(lost);
  expect(f.invoke.mock.calls[0]?.[1].signal.aborted).toBe(true);
  expect(f.publishLocked).not.toHaveBeenCalled();
  expect(f.release).toHaveBeenCalledOnce();
});

it.each(["foreign lease", "unminted authority"])(
  "refuses an isolated report with %s",
  async (invalid) => {
    const f = fixture();
    const report = async () =>
      f.providers
        .bound(f.entry, {
          deviceId: ref.deviceId,
          lease: invalid === "foreign lease" ? { ...f.lease, deviceId: "other" } : f.lease,
          authority: invalid === "unminted authority" ? { ...WORKER_AUTHORITY } : WORKER_AUTHORITY,
        })
        .impl.report(ref, f.signal);
    await expect(report()).rejects.toBeInstanceOf(IsolatedRpcError);
    expect(f.invoke).not.toHaveBeenCalled();
  },
);

it("keeps the report failure when releasing the shared lease also fails", async () => {
  const f = fixture();
  const original = new Error("report failed");
  const err = new Error("release failed");
  f.invoke.mockRejectedValueOnce(original);
  f.release.mockRejectedValueOnce(err);
  await expect(f.reports.changed(plugin, ref.deviceId)).rejects.toBe(original);
  expect(f.warn).toHaveBeenCalledWith(
    expect.any(String),
    expect.objectContaining({ deviceId: ref.deviceId, err }),
  );
});

it("uses the configured device concurrency cap for a standalone report", async () => {
  const f = fixture();
  await f.reports.changed(plugin, ref.deviceId);
  expect(f.tryShared).toHaveBeenCalledWith(ref.deviceId, 3);
});

it("reads the current instance handle only after obtaining the shared lease", async () => {
  const f = fixture();
  const handle = { id: "after" };
  f.tryShared.mockImplementationOnce(async () => {
    f.readHandle.mockResolvedValue({ handle });
    return f.lease;
  });
  await f.reports.changed(plugin, ref.deviceId);
  expect(f.tryShared).toHaveBeenCalledBefore(f.readHandle);
  expect(f.readHandle).toHaveBeenCalledBefore(f.release);
  expect(f.invoke.mock.calls[0]?.[2]).toMatchObject({
    method: "report",
    args: { device: { ...ref, handle } },
  });
});

it("rejects a shared report when the lease aborts while waiting for the device row", async () => {
  const f = fixture();
  const reason = new Error("shared lease lost");
  f.afterRowLock.mockImplementationOnce(async () => f.lost.abort(reason));
  await expect(f.reports.changed(plugin, ref.deviceId)).rejects.toBe(reason);
  expect((await f.reports.read(ref.orgId, ref.deviceId))?.revision).toBe("wide");
  expect(f.publishLocked).not.toHaveBeenCalled();
  expect(f.release).toHaveBeenCalledOnce();
});

it("drops a lifecycle report if the exclusive lease expires before the device row is locked", async () => {
  const f = fixture();
  const evaluate = vi.fn(async () => 1);
  const held = await exclusive(evaluate);
  try {
    f.afterRowLock.mockImplementationOnce(async () => {
      evaluate.mockResolvedValueOnce(0);
      await held.renew();
    });
    expect(await f.reports.refresh(f.entry, ref, f.signal, held)).toEqual({ changed: false });
    expect(held.signal.aborted).toBe(true);
    expect((await f.reports.read(ref.orgId, ref.deviceId))?.revision).toBe("wide");
    expect(f.publishLocked).not.toHaveBeenCalled();
  } finally {
    await held.release();
  }
});
