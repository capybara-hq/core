import { describe, expect, it, vi } from "vitest";
import { isInstance, SandboxService } from "../../src/sandbox/sandbox.service.js";

/** Rebuild detection compares handles independent of key order (final review m9). */
describe("isInstance", () => {
  const at = new Date("2026-10-27T10:00:00Z");
  const row = (handle: { id: string; [k: string]: unknown } | null) => ({
    handle,
    created_at: at,
  });

  it("matches a handle whose keys came back from jsonb in another order", () => {
    const gone = {
      handle: { id: "i-1", region: "eu", meta: { b: 2, a: 1 } },
      createdAt: at.getTime(),
    };
    expect(isInstance(row({ region: "eu", meta: { a: 1, b: 2 }, id: "i-1" }), gone)).toBe(true);
  });

  it("does not match another handle, another created_at, or no instance", () => {
    const gone = { handle: { id: "i-1" }, createdAt: at.getTime() };
    expect(isInstance(row({ id: "i-2" }), gone)).toBe(false);
    expect(
      isInstance({ handle: { id: "i-1" }, created_at: new Date(at.getTime() + 1) }, gone),
    ).toBe(false);
    expect(isInstance(row(null), gone)).toBe(false);
    expect(isInstance(row({ id: "i-1" }), null)).toBe(false);
  });
});

import { networkRevokes } from "../../src/sandbox/permission-ceiling-writes.js";
import { networkApplyJob } from "../../src/sandbox/service-network-jobs.js";

describe("public network publication", () => {
  const after = { mode: "allowlist", hosts: ["*.example.org"] } as const;
  const scope = { writeRoots: "instance", privateHosts: [], publicNetwork: "open" } as const;
  const epochs = { platform: 1, org: 2, device: 3, root: 4 };
  it.each([
    [["a.example.org"], false],
    [["*.example.org"], false],
    [["*.org"], true],
    [["a.example.org", "example.org"], true],
    [[], false],
    [["127.0.0.1"], true],
  ] as const)("checks admitted coverage %j against the new policy", (allowlist, expected) => {
    expect(networkRevokes({ ...scope, publicNetwork: { allowlist } }, epochs, after, false)).toBe(
      expected,
    );
  });
  it("revokes open and uncertain rules and treats conversion as a loss even for a subset", () => {
    for (const input of [
      scope,
      {},
      null,
      { ...scope, writeRoots: "unknown" },
      { ...scope, publicNetwork: null },
    ])
      expect(networkRevokes(input, epochs, after, false)).toBe(true);
    expect(
      networkRevokes({ ...scope, publicNetwork: { allowlist: [] } }, epochs, after, true),
    ).toBe(true);
  });
  it("preserves proven owner rules and owner browsing even on conversion", () => {
    expect(networkRevokes({ ...scope, writeRoots: ["/work"] }, epochs, after, true)).toBe(false);
    expect(networkRevokes(scope, { ...epochs, platform: 0, org: null }, after, true)).toBe(false);
  });
  it("owes one policy-free job per device and writer epoch", () => {
    const data = { level: "org", epoch: 5, orgId: "org", deviceId: "cloud" } as const;
    expect(networkApplyJob(data)).toEqual({
      queue: "cap-kernel-maintenance",
      name: "sandbox-network-apply",
      jobId: "sandbox-network-apply-org-5-cloud",
      orgId: "org",
      data,
    });
  });
});

import { DeviceServices } from "../../src/sandbox/device-services.js";

it("withholds a stream when authority changes while confirming a running service", async () => {
  const signal = new AbortController().signal;
  let revision = 1;
  const send = vi.fn(async () => true);
  const verifiedNetwork = vi.fn(async () => ({ kind: "allowlist", hosts: ["api.example.org"] }));
  const services = new DeviceServices(
    { verifiedNetwork } as unknown as SandboxService,
    { run: async (_key, _options, fn) => fn({ lost: signal } as never) },
    { deviceSandboxFacts: async () => ({ box: { projectReach: "machine" } }) as never },
    { run: async (fn) => fn() },
    { acquire: async () => {} },
    { readLocked: async () => ({ platform: revision, org: 0, device: 0, root: null }) },
    { assertCurrent: async () => {} },
  );
  const ensureService = vi
    .fn()
    .mockImplementationOnce(async () => {
      revision++;
      return { state: "running" };
    })
    .mockResolvedValue({ state: "running" });
  const use = () =>
    services.withConfirmedReach(
      "org",
      "device",
      "test.service",
      { id: "handle" },
      { declarations: { owner: false, egressAllowlist: true } as never, ensureService },
      signal,
      send,
    );
  await expect(use()).rejects.toThrow("authority changed");
  expect(send).not.toHaveBeenCalled();
  expect(ensureService.mock.calls[0]?.[2]).toMatchObject({
    ifRunning: true,
    rules: { publicNetwork: { allowlist: ["api.example.org"] } },
  });
  verifiedNetwork.mockRejectedValueOnce(Error("unverified instance"));
  await expect(use()).rejects.toThrow("unverified instance");
  expect(send).not.toHaveBeenCalled();
  await expect(use()).resolves.toBe(true);
  expect(send).toHaveBeenCalledOnce();
});

import {
  hasPendingLimits,
  networkGeneration,
  readInstanceLimits,
} from "../../src/sandbox/modes.js";

it.each(
  [undefined, null, [42], ["invalid"], ["api.example.org", 42], ["127.0.0.1"]].map((hosts) => ({
    hosts,
  })),
)("never repairs malformed installed hosts %j by dropping entries", ({ hosts }) => {
  const evidence = readInstanceLimits({
    mode: "sandbox",
    network: { kind: "allowlist", hosts },
    networkGeneration: 1,
  });
  expect(evidence.applied).toBeNull();
});

it.each([null, false, {}, { mode: "sandbox", network: { kind: "allowlist", hosts: [42] } }])(
  "withholds installation evidence for corrupt pending %j",
  (pending) => {
    const raw = {
      mode: "sandbox",
      network: { kind: "allowlist", hosts: [] },
      pending,
      networkGeneration: 1,
    };
    expect(hasPendingLimits(raw)).toBe(true);
    expect(readInstanceLimits(raw).applied).toBeNull();
    expect(networkGeneration({ instance_limits: raw, generation: 1 })).toBeUndefined();
  },
);

import {
  currentStore,
  TransactionHost,
  withTransactionFence,
  withTransactionFencePrelude,
} from "../../src/infra/database/transaction-host.js";
import { PermissionAuthorityLock } from "../../src/sandbox/permission-authority-lock.js";

describe("instance network authority order", () => {
  function fixture() {
    const order: string[] = [];
    const pool = { transaction: () => ({ execute: (fn: (trx: object) => unknown) => fn({}) }) };
    const txHost = new TransactionHost(pool as never, {} as never);
    const query = {
      select: () => query,
      where: () => query,
      executeTakeFirst: async () => ({ org_id: "org" }),
    };
    const db = { selectFrom: () => query };
    const shared = async (key: string) => {
      order.push(key);
    };
    const networkLock = new PermissionAuthorityLock(db as never, txHost, { shared } as never);
    const subject = { orgId: "org", deviceId: "device" };
    const vector = { platform: 1, org: 2 };
    const publication = {
      txHost,
      assertCurrent: async () => {
        networkLock.assertHeld("device", subject.deviceId);
        order.push("publication");
      },
    };
    const service: SandboxService = Object.assign(Object.create(SandboxService.prototype), {
      networkLock,
      publication,
      networkEpochs: { readLocked: async () => ({ ...vector }) },
    });
    const row = { org_id: subject.orgId, device_id: subject.deviceId, generation: 1 } as never;
    const provider = { impl: { declarations: { owner: false } } } as never;
    const snapshot = () => service["lifecycleFence"](row, provider);
    const read = () => service["withNetworkAuthority"](subject, async (v) => v);
    const renew = vi.fn(async () => true);
    const lease = { renew, signal: new AbortController().signal } as never;
    const run = <T>(fn: () => Promise<T>) =>
      withTransactionFence(async ({ shared, prelude }) => {
        expect(shared).toBe(false);
        order.push("org");
        await prelude?.();
        order.push("conversation");
      }, fn);
    return {
      order,
      txHost,
      run,
      snapshot,
      read,
      vector,
      renew,
      write: (fence: Awaited<ReturnType<typeof snapshot>>) =>
        service["networkWrite"](row, lease, fence, {}),
    };
  }

  const locks = [
    "permission-authority-platform-platform",
    "permission-authority-org-org",
    "permission-authority-device-device",
  ];
  const ordered = ["org", ...locks, "conversation", "publication"];

  it("orders the snapshot and each leased publication in separate run admissions", async () => {
    const f = fixture();
    await f.run(async () => {
      const fence = await f.snapshot();
      expect(f.order).toEqual(ordered);
      f.vector.org++;
      await expect(f.write(fence)).rejects.toMatchObject({ reason: "generation" });
      expect(f.order).toEqual([...ordered, ...ordered]);
      expect(fence.gen).toBe(1);
      f.renew.mockResolvedValueOnce(false);
      await expect(f.write(fence)).rejects.toMatchObject({ reason: "lock" });
      expect(f.order).toEqual([...ordered, ...ordered]);
    });
  });

  it("retains an earlier prelude and never reads publication after execution is revoked", async () => {
    const f = fixture();
    await f.run(() =>
      withTransactionFencePrelude(async () => {
        f.order.push("membership");
      }, f.read),
    );
    expect(f.order).toEqual(["org", "membership", ...locks, "conversation", "publication"]);
    f.order.length = 0;
    await expect(
      withTransactionFence(async ({ prelude }) => {
        await prelude?.();
        throw Error("revoked");
      }, f.read),
    ).rejects.toThrow("revoked");
    expect(f.order).toEqual(locks);
  });

  it("locks an unfenced job but refuses a live caller transaction before taking locks", async () => {
    const f = fixture();
    await expect(f.read()).resolves.toEqual(f.vector);
    expect(f.order).toEqual([...locks, "publication"]);
    f.order.length = 0;
    await f.txHost.run(async () => {
      const outer = currentStore();
      await expect(f.snapshot()).rejects.toThrow("before opening a transaction");
      expect(currentStore()).toBe(outer);
      expect(f.order).toEqual([]);
    });
  });
});

import { DeviceReplacementRequiredError, DeviceRequestNotSentError } from "@capybara-hq/plugin-sdk";

describe("retained file replacement after a suspended provider reports gone", () => {
  function replacement() {
    const handle = { id: "paused" };
    const row = {
      org_id: "org",
      device_id: "device",
      provider: "fake",
      status: "suspended",
      handle,
      fs_handle: { id: "kept" },
      fs_status: "ready",
      instance_limits: null as unknown,
    };
    const destroy = vi.fn(async () => {
      throw new DeviceReplacementRequiredError("retirement claimed");
    });
    const provider = { plugin: "fake", impl: { declarations: { owner: false }, destroy } };
    const signal = new AbortController().signal;
    const renew = vi.fn(async () => true);
    const lease = { signal, renew };
    const fence = { gen: 10 };
    const recordDestruction = vi.fn();
    const fenced = vi.fn(async (..._args: unknown[]) => {
      fence.gen++;
    });
    const service: SandboxService = Object.assign(Object.create(SandboxService.prototype), {
      fenced,
      recordDestruction,
      log: { warn: vi.fn() },
    });
    const replace = (receipt?: number) =>
      service["destroyForReplacement"](
        row.device_id,
        provider as never,
        lease as never,
        row as never,
        handle,
        fence,
        signal,
        receipt,
      );
    return { row, destroy, renew, lease, fence, replace, recordDestruction, fenced };
  }
  it("retires only this resume publication under the lease without acknowledging destruction", async () => {
    const f = replacement();
    await f.replace(f.fence.gen);
    expect(f.fenced).toHaveBeenLastCalledWith(
      f.lease,
      "device",
      f.fence,
      { instance_limits: null },
      "org",
    );
    expect(f.renew).toHaveBeenCalled();
    expect(f.recordDestruction).not.toHaveBeenCalled();
  });
  it.each(["absent", "stale", "prior pending", "lease lost", "no retirement claim"])(
    "preserves unconfirmed evidence for %s",
    async (reason) => {
      const f = replacement();
      if (reason === "prior pending") f.row.instance_limits = { pending: {} };
      if (reason === "lease lost") f.renew.mockResolvedValue(false);
      if (reason === "no retirement claim")
        f.destroy.mockRejectedValue(new DeviceRequestNotSentError("not sent"));
      const result = f.replace(reason === "absent" ? undefined : reason === "stale" ? 9 : 10);
      if (reason === "lease lost" || reason === "no retirement claim")
        await expect(result).rejects.toThrow();
      else await result;
      for (const call of f.fenced.mock.calls) expect(call[3]).toEqual({});
      expect(f.recordDestruction).not.toHaveBeenCalled();
    },
  );
});

import { deviceUnavailable } from "../../src/devices/access.js";
import { deviceNotFound } from "../../src/devices/errors.js";

it("stops an unstamped preflight on deletion without hiding provider or storage failures", async () => {
  const deviceLimits = vi.fn().mockRejectedValueOnce(deviceNotFound());
  const acquireExclusive = vi.fn();
  const service: SandboxService = Object.assign(Object.create(SandboxService.prototype), {
    require: async () => ({ plugin: "fake", impl: { declarations: { owner: false } } }),
    readRow: async () => ({
      status: "running",
      provider: "fake",
      handle: { id: "instance" },
      instance_limits: null,
    }),
    deviceLimits,
    leases: { acquireExclusive },
  });
  const apply = () =>
    service.applyLimitsIfRunning(
      { deviceId: "device", orgId: "org" },
      new AbortController().signal,
    );
  await expect(apply()).resolves.toBe("not_running");
  for (const error of [deviceUnavailable("fake"), Error("storage failed")]) {
    deviceLimits.mockRejectedValueOnce(error);
    await expect(apply()).rejects.toBe(error);
  }
  expect(acquireExclusive).not.toHaveBeenCalled();
});
