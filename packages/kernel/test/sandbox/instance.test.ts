import { describe, expect, it, vi } from "vitest";
import { isInstance, providerRefusal, SandboxService } from "../../src/sandbox/sandbox.service.js";

it.each(["create", "update"] as const)(
  "explains an open network refusal on %s without leaking provider details",
  (op) => {
    const warn = vi.fn();
    const err = new Error("provider-private-setting");
    const result = providerRefusal(
      { warn },
      err,
      { deviceId: "device", provider: "provider", op },
      { network: { kind: "open-public", hosts: [] } },
      new AbortController().signal,
    );
    expect(result).toMatchObject({
      code: "sandbox.open_network_refused",
      message:
        "The provider refused open public network access. Ask an organization admin to restrict public access to an allowlist or a super admin to check the provider's network settings.",
    });
    expect(warn).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ err, op }));
  },
);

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
  it("revokes an unparseable legacy scope even when the new policy is open", () => {
    const legacy = { ...scope, publicNetwork: { allowlist: ["*.github.io"] } };
    expect(networkRevokes(legacy, epochs, { mode: "open", hosts: [] }, false)).toBe(true);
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
  installedWider,
  networkGeneration,
  readInstanceLimits,
  sameAppliedCoverage,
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
      providers: { forDevice: () => provider },
      networkLock,
      publication,
      networkEpochs: { readLocked: async () => ({ ...vector }) },
    });
    const row = { org_id: subject.orgId, device_id: subject.deviceId, generation: 1 } as never;
    const provider = {
      plugin: "fake",
      version: "1",
      impl: { declarations: { owner: false } },
    } as never;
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

  it("admits the snapshot under the run and rechecks publication under the lease alone", async () => {
    const f = fixture();
    await f.run(async () => {
      const fence = await f.snapshot();
      expect(f.order).toEqual(ordered);
      f.vector.org++;
      await expect(f.write(fence)).rejects.toMatchObject({ reason: "generation" });
      expect(f.order).toEqual([...ordered, ...locks, "publication"]);
      expect(fence.gen).toBe(1);
      f.renew.mockResolvedValueOnce(false);
      await expect(f.write(fence)).rejects.toMatchObject({ reason: "lock" });
      expect(f.order).toEqual([...ordered, ...locks, "publication"]);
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
    const provider = {
      plugin: "fake",
      version: "1",
      impl: { declarations: { owner: false }, destroy },
    };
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
      providers: { forDevice: () => provider },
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

describe("a suspended instance with an earlier uncertain resume", () => {
  function attempt() {
    const old = { mode: "sandbox", network: { kind: "open-public", hosts: [] } };
    const target = { mode: "sandbox", network: { kind: "allowlist", hosts: ["now.example.com"] } };
    const previous = { ...old, unapplied: old, pending: old, networkGeneration: 4 };
    const kept = { id: "kept" };
    const row = {
      org_id: "org",
      device_id: "device",
      provider: "fake",
      status: "suspended",
      generation: 5,
      created_at: new Date(1),
      handle: { id: "paused" },
      fs_status: "ready",
      had_instance: true,
      fs_handle: kept,
      instance_limits: previous as unknown,
    };
    // Reads return detached snapshots. Only a generation-matching update changes durable state.
    const select = (table: string) => {
      const q = {
        select: () => q,
        selectAll: () => q,
        where: () => q,
        executeTakeFirst: async () => (table === "devices" ? { provider: "fake" } : { ...row }),
      };
      return q;
    };
    const insert = {
      columns: () => insert,
      expression: () => insert,
      onConflict: () => insert,
      execute: async () => {},
    };
    const update = () => {
      let generation: number | undefined;
      let patch: Record<string, unknown> = {};
      const q = {
        set: (values: Record<string, unknown>) => {
          patch = values;
          return q;
        },
        where: (key: string, _op: string, value: number) => {
          if (key === "generation") generation = value;
          return q;
        },
        returning: () => q,
        executeTakeFirst: async () => {
          if (generation !== row.generation) return undefined;
          if (typeof patch.instance_limits === "string")
            patch.instance_limits = JSON.parse(patch.instance_limits);
          Object.assign(row, patch);
          return { created_at: row.created_at };
        },
      };
      return q;
    };
    const signal = new AbortController().signal;
    const lease = { signal, renew: vi.fn(async () => true) };
    let version = "1";
    const change = () => {
      version = "2";
    };
    const duringResume: unknown[] = [];
    const suspend = vi.fn(async () => {});
    const resume = vi.fn(async () => {
      duringResume.push(row.instance_limits);
      return "gone";
    });
    const destroy = vi.fn(async (): Promise<void> => {
      throw new DeviceReplacementRequiredError("retirement claimed");
    });
    const create = vi
      .fn(async (_args: { fileSystem: typeof kept }) => ({ id: "new" }))
      .mockRejectedValueOnce(new DeviceRequestNotSentError("clock fence"));
    const destroyByName = vi.fn(async () => {});
    const impl = {
      declarations: { owner: false, egressAllowlist: true },
      suspend,
      resume,
      destroy,
      destroyByName,
      create,
    };
    const provider = () => ({ plugin: "fake", version, impl });
    const recordDestruction = vi.fn();
    const commitHandle = vi.fn(async () => new Date(2));
    const service: SandboxService = Object.assign(Object.create(SandboxService.prototype), {
      providers: { forDevice: provider },
      txHost: new TransactionHost(
        { transaction: () => ({ execute: (fn: (trx: object) => unknown) => fn({}) }) } as never,
        {} as never,
      ),
      db: { insertInto: () => insert, selectFrom: select, updateTable: update },
      config: { get: () => ({ sandbox: {} }) },
      log: { warn: vi.fn(), info: vi.fn() },
      wantedLimits: async () => target,
      operationIntents: {
        needsReplacement: async () => false,
        revokeIncarnation: async () => {},
        owedRevocations: async () => [],
      },
      reports: { refresh: async () => {} },
      instanceWrites: { commitHandle },
      recordDestruction,
    });
    const use = () =>
      service["ensure"](
        { deviceId: "device", orgId: "org" } as never,
        provider() as never,
        lease as never,
        signal,
        null,
      );
    const obsoleteEpoch = vi.fn(async () => {
      throw Error("epoch changed");
    });
    const quarantine = () =>
      service["quarantine"](
        { ...row } as never,
        provider() as never,
        lease as never,
        { gen: row.generation, verifyNetworkLocked: obsoleteEpoch },
        row.handle,
      );
    return {
      quarantine,
      obsoleteEpoch,
      declarations: impl.declarations,
      use,
      row,
      previous,
      target,
      kept,
      suspend,
      resume,
      destroy,
      destroyByName,
      create,
      commitHandle,
      recordDestruction,
      duringResume,
      change,
      lease,
    };
  }
  it.each([
    "version",
    "declaration",
    "owner",
    "lost lease",
    "new generation",
    "version during renewal",
  ] as const)("preserves pending after a fallback destroy with %s", async (race) => {
    const f = attempt();
    f.suspend.mockRejectedValueOnce(Error("no suspension receipt"));
    const successor = { pending: f.target };
    f.destroy.mockImplementationOnce(async () => {
      if (race === "version") f.change();
      if (race === "declaration") f.declarations.egressAllowlist = false;
      if (race === "owner") f.declarations.owner = true;
      if (race === "lost lease") f.lease.renew.mockResolvedValue(false);
      if (race === "new generation") {
        f.row.generation++;
        f.row.instance_limits = successor;
      }
      if (race === "version during renewal")
        f.lease.renew.mockImplementationOnce(async () => {
          f.change();
          return true;
        });
    });
    await expect(f.quarantine()).rejects.toMatchObject(
      race === "lost lease"
        ? { reason: "lock" }
        : race === "new generation"
          ? { reason: "generation" }
          : { code: "device.unavailable" },
    );
    expect(f.destroy).toHaveBeenCalledOnce();
    expect(f.row.status).toBe("suspended");
    expect(f.row.instance_limits).toEqual(race === "new generation" ? successor : f.previous);
    expect(f.row).not.toHaveProperty("destroyed_at");
    expect(f.recordDestruction).not.toHaveBeenCalled();
    expect(f.create).not.toHaveBeenCalled();
  });
  it("commits a confirmed fallback destroy independently of the old policy epoch", async () => {
    const f = attempt();
    f.suspend.mockRejectedValueOnce(Error("no suspension receipt"));
    f.destroy.mockResolvedValueOnce(undefined);
    await expect(f.quarantine()).resolves.toBe("destroyed");
    expect(f.obsoleteEpoch).not.toHaveBeenCalled();
    expect(f.lease.renew.mock.invocationCallOrder.at(-1)).toBeGreaterThan(
      f.destroy.mock.invocationCallOrder[0] ?? Infinity,
    );
    expect(f.row).toMatchObject({
      status: "destroyed",
      generation: 8,
      instance_limits: null,
      fs_handle: f.kept,
      destroyed_at: expect.anything(),
    });
    expect(f.recordDestruction).not.toHaveBeenCalled();
    expect(f.create).not.toHaveBeenCalled();
  });

  it("retries cold creation on the same files after confirmed suspension, gone and a not-sent create", async () => {
    const f = attempt();
    await expect(f.use()).rejects.toMatchObject({ code: "sandbox.busy" });
    await expect(f.use()).resolves.toMatchObject({ handle: { id: "new" } });
    expect(f.suspend).toHaveBeenCalledOnce();
    expect(f.resume).toHaveBeenCalledOnce();
    expect(f.destroy).toHaveBeenCalledOnce();
    expect(f.create.mock.calls.map(([args]) => args.fileSystem)).toEqual([f.kept, f.kept]);
    // The second create follows the first, whose instance was never recorded: destroyed by name.
    expect(f.destroyByName).toHaveBeenCalledOnce();
    expect(f.commitHandle).toHaveBeenCalledOnce();
    expect(f.recordDestruction).not.toHaveBeenCalled();
    expect(f.duringResume).toEqual([{ pending: f.target }]);
  });
  it("never republishes retired applied, unapplied or generation evidence with the new pending target", async () => {
    const f = attempt();
    await expect(f.use()).rejects.toMatchObject({ code: "sandbox.busy" });
    expect(f.duringResume).toEqual([{ pending: f.target }]);
    expect(f.row).toMatchObject({ status: "creating", handle: null, instance_limits: null });
  });
  it("keeps the previous pending evidence when neither suspension nor destruction was confirmed", async () => {
    const f = attempt();
    f.suspend.mockRejectedValueOnce(Error("lost reply"));
    await expect(f.use()).rejects.toBeInstanceOf(DeviceReplacementRequiredError);
    expect(f.row.instance_limits).toEqual(f.previous);
    expect(f.resume).not.toHaveBeenCalled();
    expect(f.create).not.toHaveBeenCalled();
    expect(f.recordDestruction).not.toHaveBeenCalled();
  });
  it("cannot clear a successor's pending target after a late suspend reply", async () => {
    const f = attempt();
    const successor = { pending: f.target };
    f.suspend.mockImplementationOnce(async () => {
      f.row.generation++;
      f.row.instance_limits = successor;
    });
    await expect(f.use()).rejects.toMatchObject({ reason: "generation" });
    expect(f.row.instance_limits).toEqual(successor);
    expect(f.resume).not.toHaveBeenCalled();
    expect(f.create).not.toHaveBeenCalled();
  });
  it("does not issue a resume after losing the lease at confirmed cleanup", async () => {
    const f = attempt();
    f.suspend.mockImplementationOnce(async () => {
      f.lease.renew.mockResolvedValue(false);
    });
    await expect(f.use()).rejects.toMatchObject({ reason: "lock" });
    expect(f.resume).not.toHaveBeenCalled();
    expect(f.create).not.toHaveBeenCalled();
    expect(f.recordDestruction).not.toHaveBeenCalled();
  });
  it.each(["suspend", "resume", "destroy"] as const)(
    "does not transfer a %s receipt across provider versions",
    async (step) => {
      const f = attempt();
      if (step === "suspend") f.suspend.mockImplementationOnce(async () => f.change());
      if (step === "resume")
        f.resume.mockImplementationOnce(async () => {
          f.change();
          return "gone";
        });
      if (step === "destroy")
        f.destroy.mockImplementationOnce(async () => {
          f.change();
          throw new DeviceReplacementRequiredError("claimed");
        });
      await expect(f.use()).rejects.toMatchObject({ code: "device.unavailable" });
      expect(f.row.handle).toEqual({ id: "paused" });
      if (step === "suspend") {
        expect(f.resume).not.toHaveBeenCalled();
        expect(f.row.instance_limits).toEqual(f.previous);
      } else expect(f.row.instance_limits).toEqual({ pending: f.target });
      expect(f.create).not.toHaveBeenCalled();
      expect(f.recordDestruction).not.toHaveBeenCalled();
    },
  );
});

describe("service publication evidence", () => {
  const wildcard = ["*.example.org"];
  const redundant = [...wildcard, "api.example.org"];
  const limits = (hosts: string[]) => ({
    mode: "sandbox" as const,
    network: { kind: "allowlist" as const, hosts },
  });
  const installed = { ...limits(wildcard), networkGeneration: 4 };
  const held = { id: "box", networkFence: { token: 4 } };
  const subject = { orgId: "org", deviceId: "device" };
  function fixture(evidence: unknown, hosts = wildcard, overrides: Record<string, unknown> = {}) {
    const row = {
      instance_limits: evidence,
      generation: 6,
      provider: "test",
      status: "running",
      handle: { id: "box" },
      fs_status: "ready",
      ...overrides,
    };
    const query = {
      innerJoin: () => query,
      select: () => query,
      selectAll: () => query,
      where: () => query,
      whereRef: () => query,
      executeTakeFirst: async () => row,
    };
    const svc: SandboxService = Object.create(SandboxService.prototype);
    Object.assign(svc, {
      db: { selectFrom: () => query },
      providers: {
        forDevice: () => ({ impl: { declarations: { owner: false, egressAllowlist: true } } }),
      },
      providerOf: async () => ({ plugin: "test" }),
      devicePolicy: async () => limits(hosts),
    });
    return svc;
  }
  it.each([
    { before: wildcard, after: redundant },
    { before: redundant, after: wildcard },
    {
      before: wildcard,
      after: [...wildcard, ...Array.from({ length: 100 }, (_, i) => `h${i}.example.org`)],
    },
  ])("keeps the exact installed rules across redundant edits %#", async ({ before, after }) => {
    const svc = fixture({ ...limits(before), networkGeneration: 4 }, after);
    await expect(svc.verifiedNetwork("org", "device", held)).resolves.toEqual(
      limits(before).network,
    );
    expect(await svc.limitsState(subject)).toEqual({
      applied: limits(before),
      effective: limits(after),
      pendingNextUse: false,
      pendingFilesReset: false,
    });
  });
  it.each([
    { ...installed, networkGeneration: undefined },
    { ...installed, networkGeneration: 7 },
    { ...installed, pending: limits(wildcard) },
    { ...installed, unapplied: limits(wildcard) },
  ])("does not display unconfirmed installed access %#", async (evidence) => {
    expect(await fixture(evidence).limitsState(subject)).toMatchObject({
      applied: null,
      pendingNextUse: true,
    });
  });
  it.each([
    { status: "none" },
    { status: "destroyed" },
    { status: "creating" },
    { handle: null },
    { fs_status: "lost" },
    { provider: "other" },
  ])("withholds detached installation evidence %#", async (overrides) => {
    expect((await fixture(installed, wildcard, overrides).limitsState(subject)).applied).toBeNull();
  });
  it("keeps confirmed evidence on a suspended instance", async () => {
    expect(
      (await fixture(installed, wildcard, { status: "suspended" }).limitsState(subject)).applied,
    ).toEqual(limits(wildcard));
  });
  it("displays the confirmed narrower installation separately from the target", async () => {
    const previous = limits(["api.example.org"]);
    expect(await fixture({ ...previous, networkGeneration: 4 }).limitsState(subject)).toMatchObject(
      { applied: previous, effective: limits(wildcard), pendingNextUse: true },
    );
  });
  it.each([
    null,
    { ...installed, networkGeneration: undefined },
    { ...installed, networkGeneration: 7 },
    { ...installed, pending: limits(wildcard) },
    { ...installed, pending: null },
    { ...installed, unapplied: limits(wildcard) },
    { ...installed, network: { kind: "allowlist", hosts: ["127.0.0.1"] } },
    { ...installed, ...limits(["api.example.org"]) },
    { ...installed, ...limits(["*.org"]) },
  ])("withholds uncertain or different evidence %#", async (evidence) => {
    const svc = fixture(evidence);
    await expect(svc.verifiedNetwork("org", "device", held)).rejects.toMatchObject({
      code: "not_running",
    });
    expect(await svc.limitsState(subject)).toMatchObject({
      pendingNextUse: true,
      pendingFilesReset: false,
    });
  });
  it("caps installed evidence independently of a redundant 101-host policy or pending target", async () => {
    const hosts = [...wildcard, ...Array.from({ length: 100 }, (_, i) => `h${i}.example.org`)];
    const over = limits(hosts);
    const evidence = { ...over, networkGeneration: 4 };
    const svc = fixture(evidence);
    await expect(svc.verifiedNetwork("org", "device", held)).rejects.toMatchObject({
      code: "not_running",
    });
    expect(await svc.limitsState(subject)).toEqual({
      applied: null,
      effective: limits(wildcard),
      pendingNextUse: true,
      pendingFilesReset: false,
    });
    expect(networkGeneration({ instance_limits: evidence, generation: 5 })).toBeUndefined();
    expect(sameAppliedCoverage(over, installed)).toBe(false);
    expect(sameAppliedCoverage(installed, over)).toBe(true);
    expect(sameAppliedCoverage(limits(hosts.slice(0, 100)), installed)).toBe(true);
    expect(installedWider(over.network, installed, installed)).toBe(true);
    const pending = readInstanceLimits({ ...installed, pending: over });
    expect(pending.applied).toEqual(limits(wildcard));
    expect(pending.pending?.network.hosts).toEqual([...hosts].sort());
  });
  it("requires the installed token and exact handle despite equivalent policy", async () => {
    const svc = fixture(installed, redundant);
    for (const handle of [
      { ...held, id: "other" },
      { ...held, networkFence: { token: 6 } },
      { id: "box" },
    ])
      await expect(svc.verifiedNetwork("org", "device", handle)).rejects.toMatchObject({
        code: "not_running",
      });
  });
});
