import { randomUUID } from "node:crypto";
import { getEventListeners } from "node:events";
import { deviceExecTag } from "@capybara-hq/plugin-sdk";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { DeviceProviderSelection } from "../../src/devices/device-provider-selection.js";
import { KernelDb } from "../../src/infra/database/kernel-db.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { SandboxLeases } from "../../src/sandbox/leases.js";
import { SandboxOperationIntents } from "../../src/sandbox/operation-intents.js";
import {
  assertDockerStopIdentity,
  assertE2bStopIdentity,
  bindDeviceCall,
  e2bAllocationMarker,
  newAllocationId,
  readCommandStop,
} from "../../src/sandbox/provider-dispatch.js";
import { DeviceProviders } from "../../src/sandbox/providers.js";
import { TEST_E2B_MARKERS } from "../helpers/e2b-markers.js";
import { barrier } from "../helpers/managed-background.js";
import { runConfig, startKernel, type TestKernel } from "../helpers/runs.js";
import { seedDevice } from "../helpers/sandbox.js";
import { seedConversation } from "../helpers/tool-fixtures.js";

let pg: TestContainer;
let redis: TestContainer;
let kernel: TestKernel;
let raw: ReturnType<typeof createDb>;
let db: KernelDb;
let leases: SandboxLeases;
let intents: SandboxOperationIntents;
beforeAll(async () => {
  [pg, redis] = await Promise.all([startTestPostgres(), startTestRedis()]);
  kernel = await startKernel(runConfig({ pg: pg.url, redis: redis.url }, { roles: ["api"] }));
  raw = createDb(pg.url, 4);
  db = kernel.app.get(KernelDb);
  leases = kernel.app.get(SandboxLeases);
  intents = kernel.app.get(SandboxOperationIntents);
});
afterAll(async () => {
  await raw?.destroy();
  await kernel?.close();
  await Promise.all([pg?.stop(), redis?.stop()]);
});

const created = new Date(1700000000000);
const instanceId = "same-local-id";
async function seed(provider = "device-docker") {
  const { orgId, accountId, conversationId } = await seedConversation(raw);
  const deviceId = await seedDevice(raw, orgId, accountId, provider);
  await kernelDb(raw)
    .insertInto("device_instances")
    .values({
      org_id: orgId,
      device_id: deviceId,
      provider,
      generation: 7,
      status: "running",
      handle: JSON.stringify({ id: instanceId }),
      created_at: created,
      fs_handle: JSON.stringify({ id: "fs" }),
      fs_status: "ready",
    })
    .execute();
  return { orgId, deviceId, accountId, conversationId, provider };
}

async function held() {
  const f = await seed();
  const lease = await leases.tryShared(f.deviceId, 2);
  if (!lease) throw new Error("Missing test lease");
  const allocation = {
    orgId: f.orgId,
    deviceId: f.deviceId,
    provider: f.provider,
    instanceId,
    allocationId: randomUUID(),
    instanceGeneration: randomUUID(),
  };
  const authority = {
    currentAllocation: vi.fn(async () => ({ ...allocation })),
    db,
    leases,
    selection: { isOnInOrg: vi.fn(async () => true) },
    grantLive: vi.fn(() => true),
  };
  const request = {
    provider: f.provider,
    revision: "rev1",
    method: "readFile" as const,
    principal: {
      kind: "account" as const,
      accountId: f.accountId,
      conversationId: f.conversationId,
    },
    lease,
    generation: allocation.allocationId,
    instanceId,
    parentDeadline: performance.now() + 30000,
    signal: new AbortController().signal,
  };
  return { ...f, request, authority, lease, allocation };
}

it("keeps equal provider ids in different orgs apart and freezes the admitted principal", async () => {
  const a = await held(),
    b = await held();
  try {
    const call = await withOrgScope(a.orgId, () => bindDeviceCall(a.authority, a.request));
    a.request.principal.accountId = b.accountId;
    expect(call).toMatchObject({
      orgId: a.orgId,
      deviceId: a.deviceId,
      provider: a.provider,
      instanceId,
      method: "readFile",
      point: "device-provider@2",
      holder: a.lease.token,
      principal: { accountId: a.accountId },
    });
    expect(Object.isFrozen(call) && Object.isFrozen(call.principal)).toBe(true);
    await expect(withOrgScope(b.orgId, () => call.check())).rejects.toThrow();
    await expect(
      withOrgScope(b.orgId, () => bindDeviceCall(a.authority, a.request)),
    ).rejects.toThrow();
  } finally {
    await Promise.all([a.lease.release(), b.lease.release()]);
  }
});

it.each(["replacement", "release", "disable", "grant"] as const)(
  "rechecks %s after an admission wait",
  async (change) => {
    const { authority, request, orgId, deviceId, lease } = await held();
    try {
      await withOrgScope(orgId, async () => {
        const call = await bindDeviceCall(authority, request);
        const entered = barrier(),
          resume = barrier();
        authority.selection.isOnInOrg.mockImplementationOnce(async () => {
          entered.resolve();
          await resume.promise;
          return change !== "disable";
        });
        const pending = call.check();
        await entered.promise;
        if (change === "replacement")
          await kernelDb(raw)
            .updateTable("device_instances")
            .set({ created_at: new Date(created.getTime() + 1) })
            .where("device_id", "=", deviceId)
            .execute();
        if (change === "release") await lease.release();
        if (change === "grant") authority.grantLive.mockReturnValue(false);
        resume.resolve();
        await expect(pending).rejects.toThrow();
      });
    } finally {
      await lease.release();
    }
  },
);

it.each(["createFileSystem", "create", "destroyByName", "destroyFileSystemByName"] as const)(
  "blocks %s without recoverable allocation ownership",
  async (method) => {
    const { authority, request, orgId, deviceId, lease } = await held();
    await lease.release();
    const exclusive = await leases.tryExclusive(deviceId);
    if (!exclusive) throw new Error("Missing exclusive lease");
    try {
      await kernelDb(raw)
        .updateTable("device_instances")
        .set({ status: "creating", handle: null, fs_handle: null, fs_status: "none" })
        .where("device_id", "=", deviceId)
        .execute();
      await expect(
        withOrgScope(orgId, () =>
          bindDeviceCall(authority, { ...request, lease: exclusive, method }),
        ),
      ).rejects.toThrow(/allocation/);
    } finally {
      await exclusive.release();
    }
  },
);

async function debt(provider = "device-local") {
  const f = await seed(provider);
  const machineId = provider === "device-local" ? randomUUID() : null;
  const epoch = randomUUID(),
    bootId = randomUUID(),
    connectionId = randomUUID(),
    bindingId = randomUUID();
  const processIdentity = { kind: "boot" as const, bootId };
  const connection = { machineId: machineId ?? "", epoch, connectionId, processIdentity };
  const proof = { original: processIdentity, current: async () => connection };
  if (machineId)
    await kernelDb(raw)
      .insertInto("device_machines")
      .values({
        org_id: f.orgId,
        device_id: f.deviceId,
        account_id: f.accountId,
        id: machineId,
        name: "Test",
        os: "linux",
        arch: "arm64",
        credential_hash: randomUUID(),
        boot_id: bootId,
        consent_revision: 1,
        consent: JSON.stringify({ epoch, revision: 1, outsideSandbox: false, hostServices: false }),
      })
      .execute();
  const row = await kernelDb(raw)
    .insertInto("sandbox_operation_intents")
    .values({
      operation_id: randomUUID(),
      org_id: f.orgId,
      account_id: f.accountId,
      device_id: f.deviceId,
      root_conversation_id: f.conversationId,
      conversation_id: f.conversationId,
      run_id: null,
      call_id: null,
      ordinal: 0,
      method: "exec",
      input_hash: "a".repeat(64),
      tag: deviceExecTag(Date.now(), randomUUID()),
      input: "{}",
      rules: JSON.stringify({ publicNetwork: "open", privateHosts: [], writeRoots: "instance" }),
      epochs: JSON.stringify({ platform: 0, org: 0, device: 0, root: 0 }),
      provider,
      provider_version: "1",
      instance_created_at: created,
      instance_id: instanceId,
      instance_handle: JSON.stringify({ id: instanceId }),
      instance_machine_id: machineId,
      deadline: new Date(),
      retain_until: new Date(Date.now() + 60000),
      state: "revoked",
      execution_id: randomUUID(),
      holder_token: randomUUID(),
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  if (machineId)
    await kernelDb(raw)
      .insertInto("device_work_bindings")
      .values({
        org_id: f.orgId,
        device_id: f.deviceId,
        account_id: f.accountId,
        instance_id: instanceId,
        id: bindingId,
        machine_id: machineId,
        epoch,
        tag: row.tag,
        required_scope: "{}",
        status: "stopping",
      })
      .execute();
  return { ...f, row, machineId, proof, connection, epoch, bootId, bindingId };
}

it("recovers only the original stop without a registered provider, even after name reuse", async () => {
  const { orgId, deviceId, row, machineId, proof, epoch } = await debt();
  const other = await seed();
  expect(kernel.app.get(DeviceProviders).forDevice(row.provider)).toBeUndefined();
  await kernelDb(raw)
    .updateTable("device_instances")
    .set({ created_at: new Date() })
    .where("device_id", "=", deviceId)
    .execute();
  const recover = () => readCommandStop(db, intents, row.operation_id, proof);
  await expect(withOrgScope(other.orgId, recover)).rejects.toThrow();
  await withOrgScope(orgId, async () => {
    const stop = await recover();
    expect(stop).toMatchObject({
      orgId,
      deviceId,
      machineId,
      epoch,
      instanceId,
      generation: String(created.getTime()),
      tag: row.tag,
      executionId: row.execution_id,
      operationId: row.operation_id,
      provider: row.provider,
    });
    expect(Object.isFrozen(stop)).toBe(true);
    const finish = vi.fn(async () => {});
    // Simulate two verified receipts racing at the existing settlement boundary.
    await Promise.all([
      intents.acknowledgeRevocation(row, "stopped", finish),
      intents.acknowledgeRevocation(row, "stopped", finish),
    ]);
    expect(finish).toHaveBeenCalledTimes(1);
    await expect(recover()).rejects.toThrow();
    await expect(stop.check()).rejects.toThrow();
  });
});

it("leaves the stop owed when the original enrollment is unavailable", async () => {
  const { orgId, deviceId, row, proof } = await debt();
  await withOrgScope(orgId, async () => {
    const stop = await readCommandStop(db, intents, row.operation_id, proof);
    await kernelDb(raw)
      .updateTable("device_machines")
      .set({ revoked_at: new Date() })
      .where("device_id", "=", deviceId)
      .execute();
    await expect(stop.check()).rejects.toThrow();
    expect((await intents.read(row.operation_id)).revoke_acknowledged).toBe(false);
  });
});

it.each(["device-docker", "device-e2b"])(
  "refuses %s without a host cleanup credential and resource binding",
  async (provider) => {
    const { orgId, row } = await debt(provider);
    await withOrgScope(orgId, async () => {
      await expect(readCommandStop(db, intents, row.operation_id)).rejects.toThrow(/cleanup/);
      expect((await intents.read(row.operation_id)).revoke_acknowledged).toBe(false);
    });
  },
);

it("binds an exclusive lease's call as exclusive and refuses it once the lease is downgraded", async () => {
  const { authority, request, orgId, deviceId, lease } = await held();
  await lease.release();
  const exclusive = await leases.tryExclusive(deviceId);
  if (!exclusive) throw new Error("Missing exclusive test lease");
  let current: { release(): Promise<void> } = exclusive;
  try {
    await withOrgScope(orgId, async () => {
      const call = await bindDeviceCall(authority, { ...request, lease: exclusive });
      expect(call.exclusive).toBe(true);
      await expect(call.check()).resolves.toBeUndefined();
      const shared = await exclusive.downgrade();
      current = shared;
      // the call's authority to republish ended with the exclusive lease
      await expect(call.check()).rejects.toThrow();
      const again = await bindDeviceCall(authority, { ...request, lease: shared });
      expect(again.exclusive).toBeUndefined();
      await expect(again.check()).resolves.toBeUndefined();
    });
  } finally {
    await current.release();
  }
});

it("rejects cancelled or expired calls before consulting the provider", async () => {
  const { authority, request, orgId, lease } = await held();
  try {
    await withOrgScope(orgId, async () => {
      await expect(
        bindDeviceCall(authority, { ...request, signal: AbortSignal.abort() }),
      ).rejects.toThrow();
      await expect(
        bindDeviceCall(authority, { ...request, parentDeadline: performance.now() - 1 }),
      ).rejects.toThrow();
      expect(authority.selection.isOnInOrg).not.toHaveBeenCalled();
    });
  } finally {
    await lease.release();
  }
});

it("checks the original authenticated machine and connection on every resumed call", async () => {
  const { deviceId, machineId, orgId, accountId, conversationId, provider } = await debt();
  if (!machineId) throw new Error("Missing test enrollment");
  const lease = await leases.tryShared(deviceId, 2);
  if (!lease) throw new Error("Missing test lease");
  try {
    await withOrgScope(orgId, async () => {
      const connection = { machineId, connectionId: randomUUID(), leaseGeneration: "1" };
      const current = vi.fn(async () => ({ ...connection }));
      const authority = {
        db,
        leases,
        selection: { isOnInOrg: async () => true },
        grantLive: () => true,
      };
      const request = {
        provider,
        lease,
        revision: "rev",
        method: "stat" as const,
        principal: { kind: "account" as const, accountId, conversationId },
        instanceId,
        generation: String(created.getTime()),
        parentDeadline: performance.now() + 30000,
        signal: new AbortController().signal,
      };
      await expect(bindDeviceCall(authority, request)).rejects.toThrow();
      const call = await bindDeviceCall(authority, {
        ...request,
        gateway: { connection, current },
      });
      connection.connectionId = randomUUID();
      await expect(call.check()).rejects.toThrow();
    });
  } finally {
    await lease.release();
  }
});

it("refuses an enabled device with no loaded provider and keeps its binding", async () => {
  const { authority, request, orgId, deviceId, lease, provider } = await held();
  try {
    const selection = kernel.app.get(DeviceProviderSelection);
    await withOrgScope(orgId, async () => {
      await expect(bindDeviceCall({ ...authority, selection }, request)).rejects.toThrow();
      const row = await db
        .selectFrom("devices")
        .select("provider")
        .where("org_id", "=", orgId)
        .where("id", "=", deviceId)
        .executeTakeFirstOrThrow();
      expect(row.provider).toBe(provider);
    });
  } finally {
    await lease.release();
  }
});

it("mints a fresh host UUIDv4 for each allocation and keeps the complete marker", () => {
  const first = newAllocationId();
  expect(first).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  expect(newAllocationId()).not.toBe(first);
  expect(e2bAllocationMarker(TEST_E2B_MARKERS, first)).toMatch(/^m-[0-9a-f]{32}$/);
  expect(() => e2bAllocationMarker(TEST_E2B_MARKERS, "reused-device-name")).toThrow();
});

const allocationId = "c127b72a-7132-4321-af12-64d305671fad";
const marker = TEST_E2B_MARKERS.sandbox(allocationId);
const target = {
  orgId: "org-a",
  deviceId: "dev-a",
  provider: "device-e2b",
  deploymentId: "dep-a",
  engineId: "engine-a",
  generation: "317218fd-2b10-4321-9021-fac733013abb",
  resourceId: "sb7",
  allocationId,
};
const origin = { engineId: target.engineId, deploymentId: target.deploymentId };
const inspection = { ...origin, sandboxID: "sb7", metadata: { "capybara-sandbox-name": marker } };

it("accepts the original scoped E2B identity only after exact authenticated inspection", () => {
  expect(() =>
    withOrgScope(target.orgId, () =>
      assertE2bStopIdentity(TEST_E2B_MARKERS, { ...target }, target, inspection),
    ),
  ).not.toThrow();
  expect(() =>
    withOrgScope("other", () =>
      assertE2bStopIdentity(TEST_E2B_MARKERS, { ...target }, target, inspection),
    ),
  ).toThrow();
});

it.each(Object.keys(target))("refuses a different durable %s despite an intact marker", (key) => {
  expect(() =>
    withOrgScope(target.orgId, () =>
      assertE2bStopIdentity(
        TEST_E2B_MARKERS,
        { ...target, [key]: "different" },
        target,
        inspection,
      ),
    ),
  ).toThrow();
  // Vary the original debt separately. Valid scope, resource and marker still match the ledger.
  expect(() =>
    withOrgScope(target.orgId, () =>
      assertE2bStopIdentity(
        TEST_E2B_MARKERS,
        target,
        { ...target, [key]: "different" },
        inspection,
      ),
    ),
  ).toThrow();
});

it.each(["", marker.slice(0, -1), `${marker}0`, `x${marker}`, marker.toUpperCase()])(
  "refuses partial or altered E2B marker %s",
  (value) => {
    expect(() =>
      withOrgScope(target.orgId, () =>
        assertE2bStopIdentity(TEST_E2B_MARKERS, target, target, {
          ...origin,
          sandboxID: "sb7",
          metadata: { "capybara-sandbox-name": value },
        }),
      ),
    ).toThrow();
  },
);

it("refuses copied metadata on another sandbox or a reservation with no recorded engine id", () => {
  withOrgScope(target.orgId, () => {
    expect(() =>
      assertE2bStopIdentity(TEST_E2B_MARKERS, target, target, { ...inspection, sandboxID: "sb8" }),
    ).toThrow();
    expect(() =>
      assertE2bStopIdentity(TEST_E2B_MARKERS, { ...target, resourceId: null }, target, inspection),
    ).toThrow();
    expect(() =>
      assertE2bStopIdentity(TEST_E2B_MARKERS, target, target, {
        ...origin,
        sandboxID: "sb7",
        metadata: {},
      }),
    ).toThrow();
  });
});

it.each(["engineId", "deploymentId"])("checks the host inspection %s independently", (key) => {
  withOrgScope(target.orgId, () => {
    expect(() =>
      assertE2bStopIdentity(TEST_E2B_MARKERS, target, target, { ...inspection, [key]: "other" }),
    ).toThrow();
    expect(() =>
      assertDockerStopIdentity(docker, docker, { ...dockerInspection, [key]: "other" }),
    ).toThrow();
  });
});

it.each([
  "allocationId",
  "instanceGeneration",
  "orgId",
  "deviceId",
  "provider",
  "instanceId",
] as const)(
  "fences an old cloud allocation when %s changes with the same timestamp",
  async (key) => {
    const { request, authority, lease, orgId, allocation } = await held();
    try {
      await withOrgScope(orgId, async () => {
        const call = await bindDeviceCall(authority, request);
        expect(call.generation).toBe(allocation.allocationId);
        allocation[key] = randomUUID();
        await expect(call.check()).rejects.toThrow();
      });
    } finally {
      await lease.release();
    }
  },
);

it.each(["machineId", "epoch", "connectionId", "bootId", "binding", "consent"] as const)(
  "keeps the command owed on a changed %s",
  async (key) => {
    const { orgId, row, proof, connection, bindingId } = await debt();
    await withOrgScope(orgId, async () => {
      const stop = await readCommandStop(db, intents, row.operation_id, proof);
      if (key === "bootId") connection.processIdentity.bootId = randomUUID();
      else if (key === "binding")
        await kernelDb(raw)
          .updateTable("device_work_bindings")
          .set({ epoch: randomUUID() })
          .where("id", "=", bindingId)
          .execute();
      else if (key === "consent")
        await kernelDb(raw)
          .updateTable("device_machines")
          .set({
            consent: JSON.stringify({
              epoch: randomUUID(),
              revision: 1,
              outsideSandbox: false,
              hostServices: false,
            }),
          })
          .where("id", "=", connection.machineId)
          .execute();
      else connection[key] = randomUUID();
      await expect(stop.check()).rejects.toThrow();
      expect((await intents.read(row.operation_id)).revoke_acknowledged).toBe(false);
    });
  },
);

it("matches both PID and original start time and never substitutes a later process", async () => {
  const { orgId, row, connection } = await debt();
  await withOrgScope(orgId, async () => {
    const original = { kind: "pid" as const, pid: 42, startTime: "1258" };
    const live = { ...original };
    const proof = { original, current: async () => ({ ...connection, processIdentity: live }) };
    const stop = await readCommandStop(db, intents, row.operation_id, proof);
    await expect(readCommandStop(db, intents, row.operation_id)).rejects.toThrow();
    live.startTime = "1259";
    await expect(stop.check()).rejects.toThrow();
    live.startTime = "1258";
    live.pid = 43;
    await expect(stop.check()).rejects.toThrow();
  });
});

const docker = {
  ...target,
  provider: "device-docker",
  resourceId: "c7",
  role: "instance",
  fence: "9",
};
const labels = {
  owner: "kernel",
  device: "cap-device-dev-a",
  binding: allocationId,
  role: "instance",
  generation: "317218fd-2b10-4321-9021-fac733013abb",
  fence: "9",
};
const dockerInspection = { ...origin, Id: "c7", Config: { Labels: labels } };
it("requires Docker's direct container id even with a complete copied label set", () => {
  withOrgScope(target.orgId, () => {
    expect(() => assertDockerStopIdentity(docker, docker, dockerInspection)).not.toThrow();
    expect(() =>
      assertDockerStopIdentity(docker, docker, { ...dockerInspection, Id: "c8" }),
    ).toThrow();
    expect(() =>
      assertDockerStopIdentity(docker, { ...docker, resourceId: "c8" }, dockerInspection),
    ).toThrow();
  });
});
it.each(Object.keys(labels))("checks Docker label %s", (key) => {
  expect(() =>
    withOrgScope(target.orgId, () =>
      assertDockerStopIdentity(docker, docker, {
        ...dockerInspection,
        Config: { Labels: { ...labels, [key]: "different" } },
      }),
    ),
  ).toThrow();
});

it("rechecks the stopping binding after waiting for authenticated process evidence", async () => {
  const { orgId, row, proof, connection, bindingId } = await debt();
  await withOrgScope(orgId, async () => {
    const current = async () => {
      await kernelDb(raw)
        .updateTable("device_work_bindings")
        .set({ epoch: randomUUID() })
        .where("id", "=", bindingId)
        .execute();
      return connection;
    };
    await expect(
      readCommandStop(db, intents, row.operation_id, { ...proof, current }),
    ).rejects.toThrow();
  });
});

it("releases both abort listeners on refusal, completion and cancellation", async () => {
  const { authority, request, orgId, lease } = await held();
  try {
    await withOrgScope(orgId, async () => {
      const abort = new AbortController();
      const counts = () =>
        [abort.signal, lease.signal].map((signal) => getEventListeners(signal, "abort").length);
      const baseline = counts();
      const bind = () => bindDeviceCall(authority, { ...request, signal: abort.signal });
      authority.grantLive.mockReturnValueOnce(false);
      await expect(bind()).rejects.toThrow();
      expect(counts()).toEqual(baseline);
      const first = await bind();
      expect(counts()).toEqual(baseline.map((count) => count + 1));
      first.dispose();
      first.dispose();
      expect(counts()).toEqual(baseline);
      await expect(first.check()).rejects.toThrow();
      const next = await bind();
      abort.abort();
      expect(next.signal.aborted).toBe(true);
      expect(counts()).toEqual(baseline);
    });
  } finally {
    await lease.release();
  }
});
