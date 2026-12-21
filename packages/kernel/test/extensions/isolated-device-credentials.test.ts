import { randomBytes, randomUUID } from "node:crypto";
import { startTestPostgres, startTestRedis } from "@capybara-hq/testing";
import { Redis } from "ioredis";
import { sql } from "kysely";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { createKeyring } from "../../src/ctx/secrets.js";
import { kernelDb } from "../../src/db/kernel-schema.js";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import { CloudCredentials } from "../../src/erasure/cloud-credentials.js";
import { CloudKeys } from "../../src/erasure/cloud-keys.js";
import { GrantEpoch } from "../../src/extensions/grant-epoch.js";
import { type BrokerOptions, createIsolatedBroker } from "../../src/extensions/isolated/broker.js";
import { CodecInvocation } from "../../src/extensions/isolated/codecs/index.js";
import { runDeviceBroker } from "../../src/extensions/isolated/device-provider-broker.js";
import { resolveCloudCredentials } from "../../src/extensions/isolated/device-provider-credentials.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { LockService } from "../../src/infra/lock/lock.service.js";
import { KERNEL_MIGRATIONS_DIR } from "../../src/kernel.js";
import { createLogger } from "../../src/log.js";
import { DockerAllocations } from "../../src/sandbox/docker-allocations.js";
import type { BoundDeviceCall } from "../../src/sandbox/provider-dispatch.js";
import { bindDeviceCall, e2bAllocationMarker } from "../../src/sandbox/provider-dispatch.js";
import {
  E2B_ENVD_USER_AUTH,
  e2bEndpointDigest,
} from "../../src/sandbox/provider-transports/e2b.js";
import { TEST_E2B_MARKERS } from "../helpers/e2b-markers.js";
import { handlesFor } from "../helpers/identity.js";
import { seedDevice } from "../helpers/sandbox.js";
import { seedConversation } from "../helpers/tool-fixtures.js";

let pg: Awaited<ReturnType<typeof startTestPostgres>>,
  raw: ReturnType<typeof createDb>,
  h: ReturnType<typeof handlesFor>,
  credentials: CloudCredentials;
const provider = "device-e2b";
const instanceId = "sb7";
const keyring = createKeyring(randomBytes(32), []);
async function seed(name: string) {
  const { orgId, accountId } = await seedConversation(raw);
  const deviceId = await seedDevice(raw, orgId, accountId, provider);
  const allocationId = randomUUID(),
    generation = randomUUID(),
    route = randomUUID();
  const engineId = randomUUID(),
    deploymentId = randomUUID(),
    domain = `${name}.invalid`,
    origin = `https://api.${domain}`,
    digest = name.repeat(64);
  const endpointDigest = e2bEndpointDigest(origin, domain);
  await sql`INSERT INTO capybara.device_cleanup_routes VALUES
 (${route},'device-e2b',${engineId},${deploymentId},${endpointDigest},'platform')`.execute(raw);
  await kernelDb(raw)
    .insertInto("device_instances")
    .values({
      org_id: orgId,
      device_id: deviceId,
      provider,
      generation: 1,
      status: "running",
      handle: JSON.stringify({ id: instanceId }),
      fs_handle: JSON.stringify({ id: "fs" }),
      fs_status: "ready",
    })
    .execute();
  const value = { apiKey: `private-api-${name}` };
  const version = await withOrgScope(orgId, () =>
    h.txHost.run(async () => {
      const pinned = await credentials.snapshot(route, value.apiKey);
      await h.db
        .insertInto("device_provider_allocations")
        .values({
          org_id: orgId,
          device_id: deviceId,
          allocation_id: allocationId,
          provider,
          resource_role: "instance",
          state: "bound",
          engine_resource_id: instanceId,
          engine_id: engineId,
          deployment_id: deploymentId,
          instance_generation: generation,
          fence: 1,
          profile_digest: digest,
          credential_origin: "platform",
          cleanup_credential_ref: pinned,
          parent_fs_allocation_id: null,
        })
        .execute();
      return pinned;
    }),
  );
  // A newer live key is the head now; this device keeps its pin.
  await withOrgScope(orgId, () =>
    h.txHost.run(() => credentials.snapshot(route, `rotated-${name}`)),
  );
  const record = {
    orgId,
    deviceId,
    allocationId,
    provider,
    engineId,
    deploymentId,
    version,
    namespace: "kernel",
    name: "device-e2b",
    endpointDigest: endpointDigest.toString("hex"),
  };
  return { ...record, origin, domain, route, generation, digest, value };
}
type Tenant = Awaited<ReturnType<typeof seed>>;
let a: Tenant, b: Tenant;
beforeAll(async () => {
  pg = await startTestPostgres();
  await migrate(pg.url, { schema: "capybara", dir: KERNEL_MIGRATIONS_DIR });
  raw = createDb(pg.url, 3);
  h = handlesFor(raw);
  credentials = new CloudCredentials(h.db, h.txHost, new CloudKeys(h.db, keyring, h.txHost));
  a = await seed("a");
  b = await seed("b");
});
afterAll(async () => {
  await raw?.destroy();
  await pg?.stop();
});

async function run(
  t: Tenant,
  route: Tenant,
  change: Record<string, unknown> = {},
  mode = "normal",
) {
  const { orgId, deviceId, allocationId, generation } = t;
  let now = 0;
  const epoch = new GrantEpoch({
    read: async () => "7",
    maxAgeMs: 3000,
    now: () => now,
    onChange: vi.fn(),
    onSettleDeadline: vi.fn(),
    onExpired: vi.fn(),
  });
  await epoch.refresh();
  try {
    return await withOrgScope(orgId, async () => {
      const check = vi.fn(() => epoch.fresh() === "7");
      const bound = await bindDeviceCall(
        {
          db: h.db,
          selection: { isOnInOrg: async () => true },
          grantLive: check,
          leases: { holderLive: async () => true, exclusiveLive: async () => true },
          currentAllocation: async () => ({
            orgId,
            deviceId,
            allocationId,
            instanceGeneration: generation,
            provider,
            instanceId,
          }),
        },
        {
          provider,
          revision: "rev",
          instanceId,
          generation: allocationId,
          method: "readFile",
          principal: { kind: "worker" },
          parentDeadline: performance.now() + 30000,
          signal: new AbortController().signal,
          lease: {
            kind: "shared",
            deviceId,
            token: "holder",
            signal: new AbortController().signal,
            renew: async () => true,
            release: async () => {},
            downgrade: vi.fn(),
          },
        },
      );
      const dispose = vi.fn(bound.dispose);
      const lane = {
        orgId,
        mode: "org",
        role: "worker",
        revision: "rev",
        invocation: randomUUID(),
        lane: "lane",
      } as const;
      const codec = new CodecInvocation<unknown, unknown>(lane, {
        now: () => now,
        parentDeadline: 30000,
        maxTimeoutMs: 30000,
        maxReferences: 16,
      });
      const broker = createIsolatedBroker({
        plugin: provider,
        revision: "rev",
        current: () => true,
        network: vi.fn(),
        keys: vi.fn(),
        effects: vi.fn(),
        ctx: {} as BrokerOptions["ctx"],
      });
      const describe = vi.fn(async (org: string, id: string) => {
        const stored = await credentials.describe(org, id);
        if (!stored) throw new Error("Missing metadata");
        if (mode === "expiry") now = 3000;
        return { ...stored, ...change };
      });
      const open = vi.fn(
        (
          org: string,
          id: string,
          namespace: "kernel",
          name: "device-docker" | "device-e2b",
          version: string,
        ) => credentials.open(org, id, namespace, name, version),
      );
      let lastSignal: AbortSignal | undefined;
      let release: () => void = () => {};
      const send = vi.fn(async (wire: string, signal: AbortSignal) => {
        lastSignal = signal;
        if (mode === "deadline") {
          now = 30000;
          expect(() => codec.remainingMs()).toThrow();
          await new Promise<void>((resolve) => {
            release = resolve;
          });
        }
        return {
          body:
            JSON.parse(wire).method === "GET"
              ? {
                  sandboxID: instanceId,
                  metadata: {
                    "capybara-sandbox-name": e2bAllocationMarker(TEST_E2B_MARKERS, allocationId),
                  },
                  templateID: "tpl7",
                  domain: route.domain,
                  state: "running",
                  envdAccessToken: "machine-only",
                }
              : { event: { start: { pid: 79 } } },
        };
      });
      const db = kernelDb(raw).withPlugin({
        transformQuery: ({ node }) => node,
        async transformResult({ result }) {
          if (mode === "postAllocation" && open.mock.calls.length) now = 3000;
          return result;
        },
      });
      const host = {
        markers: async () => TEST_E2B_MARKERS,
        db,
        recordFailure: vi.fn(),
        route: {
          engineId: route.engineId,
          deploymentId: route.deploymentId,
          apiOrigin: route.origin,
          domain: route.domain,
          cleanupCredentialRef: route.version,
          // A stale caller may still carry untrusted defaults. They must not reach the route.
          apiKey: "rotated",
          userAuth: "rotated",
          send,
        },
        profile: {
          alias: "demo",
          templateID: "tpl7",
          cpuCount: 1,
          memoryMB: 512,
          diskSizeMB: 1024,
          timeout: 300,
          digest: t.digest,
        },
        supervisor: async () => null,
        verifyNetwork: async () => true,
        verifyProcess: async () => true,
        verifyStop: async () => null,
      };
      let pending: Promise<unknown> | undefined;
      const config = {
        codec,
        store: { db, describe, open },
        effective: async () => ({
          engine: {
            kind: "device-e2b" as const,
            host,
            generation,
            work: { method: "readFile" as const, path: "/workspace/a.txt", maxBytes: 3 },
          },
        }),
      };
      const invoked = runDeviceBroker(
        { ...bound, dispose },
        {
          ...config,
          lanes: {
            async invoke(_method, issue, scope) {
              const args = typeof issue === "function" ? issue() : issue;
              pending = broker("broker.device.step", [...args], scope, bound.signal, lane);
              return pending;
            },
          },
        },
      );
      // Cloud work acceptance is deliberately insufficient for terminal settlement. Once a
      // request may have reached the engine, the effect is unknown rather than failed.
      const failure = await invoked.catch((error: unknown) => error);
      expect(failure).toMatchObject({
        message:
          send.mock.calls.length > 0
            ? "Device operation outcome is unknown"
            : "Device provider failed",
      });
      expect(dispose).toHaveBeenCalledOnce();
      expect(codec.referenceCount).toBe(0);
      release();
      const reply = await pending;
      return { send, open, describe, reply, lastSignal, check };
    });
  } finally {
    epoch.stop();
  }
}

it("selects each org's retained version on its approved route after rotation", async () => {
  for (const tenant of [a, b]) {
    const { reply, open, send } = await run(tenant, tenant);
    expect(open).toHaveBeenCalledExactlyOnceWith(
      tenant.orgId,
      tenant.allocationId,
      "kernel",
      "device-e2b",
      tenant.version,
    );
    expect(reply).toStrictEqual({ ok: true, value: { state: "accepted" } });
    const wires = send.mock.calls.map(([wire]) => JSON.parse(wire));
    expect(wires).toHaveLength(3);
    expect(wires[0]).toMatchObject({
      origin: tenant.origin,
      headers: { "X-API-Key": tenant.value.apiKey },
    });
    expect(wires[2]).toMatchObject({
      origin: `https://49983-sb7.${tenant.domain}`,
      headers: { Authorization: E2B_ENVD_USER_AUTH },
    });
    expect(JSON.stringify(wires)).not.toContain("rotated");
  }
});
it.each([
  "orgId",
  "deviceId",
  "allocationId",
  "namespace",
  "version",
  "name",
  "endpointDigest",
  "engineId",
  "deploymentId",
  "route",
])("refuses a crossed %s before opening a value or sending", async (key) => {
  const change =
    key === "route"
      ? {}
      : {
          [key]:
            key === "namespace" ? "other" : key === "name" ? "exec-input" : b[key as keyof Tenant],
        };
  const { open, send } = await run(a, key === "route" ? b : a, change);
  expect(open).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
});
it("refuses a retired retained version even when a current key is available", async () => {
  const t = await seed("c");
  await sql`UPDATE capybara.device_cleanup_credentials SET retired_at=now() WHERE version_id=${t.version}`.execute(
    raw,
  );
  const { open, send, reply } = await run(t, t);
  expect(open).toHaveBeenCalledExactlyOnceWith(
    t.orgId,
    t.allocationId,
    "kernel",
    "device-e2b",
    t.version,
  );
  expect(send).not.toHaveBeenCalled();
  expect(reply).toMatchObject({ ok: false });
});
it("expires the real bound grant while the credential lookup waits", async () => {
  const { describe, open, send, check } = await run(a, a, {}, "expiry");
  expect(describe).toHaveBeenCalledOnce();
  expect(check).toHaveLastReturnedWith(false);
  expect(open).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
});
it("propagates deadline expiry to the active E2B receiver and rejects its late reply", async () => {
  const { lastSignal, send, reply } = await run(a, a, {}, "deadline");
  expect(lastSignal?.aborted).toBe(true);
  expect(send).toHaveBeenCalledOnce();
  expect(reply).toMatchObject({ ok: false });
});

it("rechecks the grant after E2B allocation readback and before its first request", async () => {
  const { open, send, check } = await run(a, a, {}, "postAllocation");
  expect(open).toHaveBeenCalledOnce();
  expect(check).toHaveLastReturnedWith(false);
  expect(send).not.toHaveBeenCalled();
});

it("keeps Docker volume size only on workspace allocations and refuses mutation", async () => {
  const { orgId, accountId } = await seedConversation(raw);
  const deviceId = await seedDevice(raw, orgId, accountId, "device-docker");
  const row = {
    org_id: orgId,
    device_id: deviceId,
    provider: "device-docker",
    deployment_id: randomUUID(),
    engine_id: randomUUID(),
    profile_digest: "a".repeat(64),
    resource_role: "workspace",
    instance_generation: randomUUID(),
    allocation_id: randomUUID(),
    fence: 1,
    credential_origin: "keyless" as const,
    cleanup_credential_ref: null,
    parent_fs_allocation_id: null,
    docker_disk_mb: 4096,
  };
  const db = kernelDb(raw);
  await db.insertInto("device_provider_allocations").values(row).execute();
  for (const change of [{ resource_role: "instance" }, { docker_disk_mb: 0 }]) {
    await expect(
      db
        .insertInto("device_provider_allocations")
        .values({
          ...row,
          ...change,
          allocation_id: randomUUID(),
          instance_generation: randomUUID(),
        })
        .execute(),
    ).rejects.toMatchObject({ code: "23514" });
  }
  await expect(
    sql`UPDATE capybara.device_provider_allocations SET docker_disk_mb=2 WHERE org_id=${orgId} AND allocation_id=${row.allocation_id}`.execute(
      raw,
    ),
  ).rejects.toMatchObject({ code: "23514" });
});

it("recovers the original resource sizes on a second replica and fences allocation commits", async () => {
  const { orgId, accountId } = await seedConversation(raw);
  const provider = "device-docker";
  const deviceId = await seedDevice(raw, orgId, accountId, provider);
  const name = `cap-device-${deviceId}`;
  const pair = { engine_id: randomUUID(), deployment_id: randomUUID() };
  const route = {
    origin: "http://engine.invalid",
    engineId: pair.engine_id,
    deploymentId: pair.deployment_id,
  };
  const db = kernelDb(raw);
  const signal = new AbortController().signal;
  const base = {
    deviceId,
    orgId,
    provider,
    exclusive: true,
    check: async () => {},
    signal,
  } as unknown as BoundDeviceCall;
  const limits = { cpu: 2, memoryMb: 512, diskMb: 2048, maxCommandSeconds: 60 };
  const maxima = { maxCpu: 64, maxMemoryMb: 262144 };
  const replica = () =>
    new DockerAllocations(
      h.db,
      h.txHost,
      { read: async () => pair } as never,
      {} as never,
      {
        get: () => ({
          sandbox: {
            dockerEngine: { url: route.origin },
            limits: maxima,
          },
          deployment: { id: pair.deployment_id },
        }),
      } as never,
    );
  const update = () =>
    db
      .updateTable("device_instances")
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId);
  await db
    .insertInto("device_instances")
    .values({ org_id: orgId, device_id: deviceId, provider, generation: 1, status: "creating" })
    .execute();
  await withOrgScope(orgId, async () => {
    const first = replica();
    await expect
      .soft(
        first.prepare(
          { ...base, method: "destroyFileSystem" },
          { method: "destroyFileSystem", args: { fileSystem: { id: name } } },
          {},
          true,
          false,
        ),
      )
      .rejects.toThrow("Docker allocation");
    const fs = await first.prepare(
      { ...base, method: "createFileSystem" },
      { method: "createFileSystem", args: { name, limits } },
      {},
      true,
      false,
    );
    if (!fs) throw new Error("Missing filesystem allocation");
    await fs.deps.bind(fs.binding.generation, name, signal);
    await update()
      .set({ generation: 2, fs_handle: JSON.stringify({ id: name }), fs_status: "ready" })
      .execute();
    const args = {
      name,
      limits: { ...limits, diskMb: 4096 },
      rules: { publicNetwork: "open" as const, writeRoots: "instance" as const, privateHosts: [] },
      fileSystem: { id: name },
      fence: { token: 2 },
    };
    await expect
      .soft(
        first.prepare(
          { ...base, method: "create" },
          { method: "create", args: { ...args, image: "override" } },
          {},
          true,
          false,
        ),
      )
      .rejects.toThrow("Docker allocation");
    const instance = await first.prepare(
      { ...base, method: "create" },
      { method: "create", args },
      {},
      true,
      false,
    );
    if (!instance) throw new Error("Missing instance allocation");
    const handle = { id: "a".repeat(64), networkFence: { token: 3 } };
    await instance.deps.bind(instance.binding.generation, handle.id, signal);
    // A crash before commitHandle leaves only the allocation and creating row.
    const recovery = await replica().prepare(
      { ...base, method: "destroyByName" },
      { method: "destroyByName", args: { name, fence: { token: 2 } } },
      {},
      true,
      false,
    );
    expect(recovery?.deps.profile).toMatchObject({
      diskMb: 4096,
      memory: 536870912,
      nanoCpus: 2000000000,
    });
    await expect(
      replica().prepare(
        { ...base, method: "destroy" },
        { method: "destroy", args: { h: handle, fence: { token: 2 } } },
        {},
        true,
        false,
      ),
    ).resolves.toBeDefined();
    await update()
      .set({
        generation: 3,
        status: "running",
        handle: JSON.stringify({ id: handle.id }),
        instance_limits: JSON.stringify({ docker: args.limits }),
      })
      .execute();
    await expect(
      instance.deps.bind(instance.binding.generation, "b".repeat(64), signal),
    ).rejects.toThrow("lease changed");
    const read = () =>
      replica().prepare(
        { ...base, method: "stat" },
        { method: "stat", args: { h: handle, rules: args.rules, path: "/workspace" } },
        {},
        true,
        false,
      );
    const again = await read();
    expect(again?.deps.profile).toMatchObject({
      memory: 536870912,
      nanoCpus: 2000000000,
      diskMb: 4096,
      fileSystem: { diskMb: 2048, allocationId: fs.binding.generation },
    });
    await update()
      .set({ instance_limits: JSON.stringify({ docker: { ...args.limits, cpu: 4 } }) })
      .execute();
    await expect.soft(read()).rejects.toThrow("Docker allocation");
    await update().set({ instance_limits: null }).execute();
    await expect(read()).rejects.toThrow("Docker resource");
    await update()
      .set({ instance_limits: JSON.stringify({ docker: args.limits }) })
      .execute();
    await update()
      .set({ handle: JSON.stringify({ id: "b".repeat(64) }) })
      .execute();
    await expect.soft(read()).rejects.toThrow("Docker allocation");
    await update().set({ handle: null, status: "creating" }).execute();
    const changed = { runtime: "runc", sandboxImage: `new@sha256:${"b".repeat(64)}` };
    await update()
      .set({ handle: JSON.stringify({ id: handle.id }), status: "running" })
      .execute();
    const cleanup = (call: Parameters<DockerAllocations["prepare"]>[1]) =>
      replica().prepare({ ...base, method: call.method }, call, changed, false, false);
    await expect(
      cleanup({ method: "stat", args: { h: handle, rules: args.rules, path: "/workspace" } }),
    ).rejects.toThrow("Docker allocation");
    const destroy = { method: "destroy", args: { h: handle, fence: { token: 3 } } } as const;
    await expect.soft(cleanup(destroy)).resolves.toBeDefined();
    maxima.maxCpu = 1;
    maxima.maxMemoryMb = 256;
    await expect(read()).rejects.toThrow("Docker resource");
    await expect.soft(cleanup({ method: "suspend", args: { h: handle } })).resolves.toBeDefined();
    await expect.soft(cleanup(destroy)).resolves.toBeDefined();
    await update().set({ instance_limits: null }).execute();
    await expect(cleanup(destroy)).rejects.toThrow("Docker resource");
    await update()
      .set({
        handle: null,
        status: "creating",
        instance_limits: JSON.stringify({ docker: args.limits }),
      })
      .execute();
    const byName = await replica().prepare(
      { ...base, method: "destroyByName" },
      { method: "destroyByName", args: { name, fence: { token: 3 } } },
      changed,
      false,
      false,
    );
    if (!byName) throw new Error("Missing cleanup binding");
    await resolveCloudCredentials(
      { ...base, ...byName.binding, method: "destroyByName" },
      {
        kind: "device-docker",
        profile: byName.deps.profile,
        work: { method: "destroyByName", name, fence: "3" },
        route: route as never,
      },
      byName.deps.store,
    );
    await byName.finish();
    const destroyFs = await cleanup({
      method: "destroyFileSystem",
      args: { fileSystem: { id: name } },
    });
    expect(destroyFs?.deps.profile.fileSystem.diskMb).toBe(2048);
    await destroyFs?.finish();
    expect(
      await db
        .selectFrom("device_provider_allocations")
        .select("state")
        .where("device_id", "=", deviceId)
        .execute(),
    ).toEqual([{ state: "retired" }, { state: "retired" }]);
  });
});

it("fences Kubernetes reservations, network repair, policy publication and cleanup", async ({
  onTestFinished,
}) => {
  const { KubernetesAllocations } = await import("../../src/sandbox/kubernetes-allocations.js");
  const provider = "device-kubernetes";
  const { orgId, accountId } = await seedConversation(raw);
  const { DeviceKubernetesEnrollment } = await import("../../src/sandbox/kubernetes/enrollment.js");
  const rd = await startTestRedis();
  const redis = new Redis(rd.url);
  onTestFinished(async () => {
    redis.disconnect();
    await rd.stop();
  });
  const enrollment = new DeviceKubernetesEnrollment(
    h.db,
    h.txHost,
    new LockService(redis, createLogger("error")),
    {} as never,
  );
  const signal = new AbortController().signal;
  const namespace = "capybara-devices";
  const deploymentId = randomUUID();
  vi.spyOn(enrollment, "measure").mockResolvedValue({
    clusterUid: randomUUID(),
    deploymentId,
    namespace,
  });
  // The first device is admitted after automatic enrollment, before any reservation.
  const { engineId } = await enrollment.current(signal);
  const deviceId = await seedDevice(raw, orgId, accountId, provider);
  const db = kernelDb(raw);
  const name = `cap-device-${deviceId}`;
  await db
    .insertInto("device_instances")
    .values({ org_id: orgId, device_id: deviceId, provider, generation: 1, status: "creating" })
    .execute();
  const limits = { cpu: 2, memoryMb: 512, diskMb: 2048, maxCommandSeconds: 60 };
  const pins = {
    sandboxImage: `example.org/sandbox@sha256:${"a".repeat(64)}`,
    egressImage: `example.org/egress@sha256:${"b".repeat(64)}`,
    agentDigest: "c".repeat(64),
  };
  const base = {
    orgId,
    deviceId,
    provider,
    exclusive: true,
    check: async () => {},
    signal,
  } as unknown as BoundDeviceCall;
  const allocations = new KubernetesAllocations(h.db, h.txHost, enrollment, {
    get: () => ({
      devices: { kubernetes: { namespace, storageClass: "block" } },
      deployment: { id: deploymentId },
      sandbox: { limits: { maxCpu: 8, maxMemoryMb: 4096 } },
    }),
  } as never);
  await withOrgScope(orgId, async () => {
    const fs = await allocations.prepare(
      { ...base, method: "createFileSystem" },
      { method: "createFileSystem", args: { name, limits } },
      {},
      pins,
      false,
    );
    if (!fs) throw Error("Missing workspace");
    await expect(fs.deps.bind(fs.binding.generation, "foreign", signal)).rejects.toThrow();
    await fs.deps.bind(fs.binding.generation, name, signal);
    await db
      .updateTable("device_instances")
      .set({ fs_handle: JSON.stringify({ id: name }), fs_status: "ready" })
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .execute();
    const args = {
      name,
      limits,
      fileSystem: { id: name },
      rules: { publicNetwork: "open" as const, writeRoots: "instance" as const, privateHosts: [] },
      fence: { token: 1 },
    };
    const create = (check = base.check) =>
      allocations.prepare(
        { ...base, check, method: "create" },
        { method: "create", args },
        {},
        pins,
        false,
      );
    const instance = await create();
    if (!instance) throw Error("Missing instance");
    expect(instance.deps.profile.fileSystem.allocationId).toBe(fs.binding.generation);
    await expect(instance.deps.verifiedIncarnation("early")).rejects.toThrow();
    const pod = randomUUID();
    await expect(
      instance.deps.bind(instance.binding.generation, "not-a-uid", signal),
    ).rejects.toThrow();
    await instance.deps.bind(instance.binding.generation, pod, signal);
    await instance.deps.verifiedIncarnation("first");
    await expect(instance.deps.verifiedIncarnation("replacement")).rejects.toThrow();
    const { KubernetesDispatch } = await import("../../src/sandbox/kubernetes-dispatch.js");
    const { markIsolatedPoint } = await import("../../src/extensions/isolated/cold-start.js");
    const { WORKER_AUTHORITY, accountAuthority } = await import(
      "../../src/sandbox/device-call-authority.js"
    );
    const { DOCKER_TRANSPORT_DECLARATIONS: declarations, DOCKER_TRANSPORT_METHODS } = await import(
      "../../src/sandbox/provider-transports/docker.js"
    );
    const { baselineRules } = await import("../../src/sandbox/operation-rules.js");
    const { sandboxLeasesFor, sandboxServiceFor } = await import("../helpers/sandbox.js");
    const stat = vi.fn(async () => ({ size: 0, isDir: true }));
    const point = markIsolatedPoint(
      {
        ...Object.fromEntries([...DOCKER_TRANSPORT_METHODS].map((m) => [m, vi.fn()])),
        stat,
        declarations,
      },
      "revision",
      pins,
    );
    const current = {
      isolated: true,
      signal,
      config: {},
      confirmKubernetesProvider: async () => true,
    };
    const dispatch = new KubernetesDispatch(
      { servingDeviceInstance: () => current } as never,
      {} as never,
      allocations,
    );
    const facade = dispatch.facade({
      plugin: provider,
      impl: point,
      inflight: { run: (s: AbortSignal, fn: (s: AbortSignal) => unknown) => fn(s) },
    } as never);
    const entry = { plugin: provider, version: "1", impl: facade() };
    const leases = sandboxLeasesFor({ redis, log: {} });
    const service = sandboxServiceFor({
      db,
      redis,
      leases,
      log: {},
      providers: () => [entry],
      config: () => ({ sandbox: { lockWaitSeconds: 5 } }) as never,
    });
    Object.assign(service["providers"], {
      bound: (_: unknown, scope: Parameters<typeof facade>[0]) => ({
        ...entry,
        impl: facade(scope),
      }),
    });
    const applied = {
      mode: "sandbox" as const,
      network: { kind: "allowlist" as const, hosts: ["example.org"] },
    };
    const want = {
      ...limits,
      mode: "sandbox" as const,
      network: { kind: "open-public" as const, hosts: [] },
    };
    const prior = baselineRules(declarations, applied.network);
    const target = baselineRules(declarations, want.network);
    vi.spyOn(service, "devicePolicy").mockResolvedValue({ ...applied, allowedMode: "sandbox" });
    const handle = { id: pod };
    const ctx = { orgId, deviceId };
    const original = await db
      .updateTable("device_instances")
      .set({
        handle: JSON.stringify(handle),
        status: "running",
        generation: 2,
        instance_limits: JSON.stringify({ ...applied, docker: limits, networkGeneration: 1 }),
      })
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .returningAll()
      .executeTakeFirstOrThrow();
    // A confirmed publication keeps its token across unrelated generation increments.
    expect(
      await service["republishNetwork"](
        ctx as never,
        entry,
        { handle, createdAt: original.created_at.getTime() },
        signal,
      ),
    ).toBe(true);
    expect(stat).toHaveBeenCalledWith(
      { ...handle, networkFence: { token: 1 } },
      { path: "/workspace", rules: prior },
      expect.anything(),
    );
    let lease = await leases.acquireExclusive(deviceId, signal);
    try {
      let worker = facade({ deviceId, lease, authority: WORKER_AUTHORITY });

      const read = (token: number, rules = target, path = "/workspace", impl = worker) =>
        impl.stat({ ...handle, networkFence: { token } }, { path, rules }, signal);
      await expect(read(1, target)).rejects.toThrow();
      await expect(read(1, prior, "/workspace/file")).rejects.toThrow();
      await expect(read(2, prior)).rejects.toThrow();

      await expect(
        worker.stat(handle, { path: "/workspace", rules: prior }, signal),
      ).rejects.toThrow();
      const fence = { gen: original.generation };
      // Leave the first publication pending, as after an interrupted update.
      await service["markPending"](original, lease, fence, want);
      await expect(read(1, prior)).rejects.toThrow();
      await expect(read(3, prior)).rejects.toThrow();
      await expect(read(3, target, "/workspace/file")).rejects.toThrow();
      await expect(read(3, { ...target, writeRoots: [] })).rejects.toThrow();
      lease = await lease.downgrade();
      const user = facade({
        deviceId,
        lease,
        authority: accountAuthority({ accountId, conversationId: null }),
      });
      await expect(
        read(3, target, "/workspace", facade({ deviceId, lease, authority: WORKER_AUTHORITY })),
      ).rejects.toThrow();
      await expect(read(3, target, "/workspace", user)).rejects.toThrow();
      await expect(read(1, prior, "/workspace", user)).rejects.toThrow();
      expect(stat).toHaveBeenCalledOnce();
      await lease.release();
      lease = await leases.acquireExclusive(deviceId, signal);
      worker = facade({ deviceId, lease, authority: WORKER_AUTHORITY });
      const pending = await service["readRow"](ctx);
      if (!pending) throw Error("Missing pending instance");
      await service["applyLimits"](
        null,
        { ...entry, impl: worker },
        lease,
        pending,
        handle,
        fence,
        signal,
        want,
      );
      expect(stat).toHaveBeenLastCalledWith(
        { ...handle, networkFence: { token: 4 } },
        { path: "/workspace", rules: target },
        expect.anything(),
      );
      expect((await service["readRow"](ctx))?.instance_limits).toMatchObject({
        networkGeneration: 4,
        network: want.network,
      });
      await expect(read(5)).rejects.toThrow();
      await expect(read(4)).resolves.toMatchObject({ isDir: true });
      args.fence.token = fence.gen;
    } finally {
      await lease.release();
    }
    const destroy = await allocations.prepare(
      { ...base, method: "destroyByName" },
      { method: "destroyByName", args: { name, fence: { token: 1 } } },
      {},
      pins,
      false,
    );
    if (!destroy) throw Error("Missing cleanup");
    expect(destroy.deps.profile.incarnation).toBe("first");
    await destroy.finish();
    const setHandle = async (id: string | null) => {
      await db
        .updateTable("device_instances")
        .set({
          handle: id ? JSON.stringify({ id }) : null,
          status: id ? "destroyed" : "creating",
          instance_limits: null,
        })
        .where("org_id", "=", orgId)
        .where("device_id", "=", deviceId)
        .execute();
    };
    const retry = (id: string) =>
      allocations.prepare(
        { ...base, method: "destroy" },
        { method: "destroy", args: { h: { id }, fence: { token: 1 } } },
        {},
        pins,
        false,
      );
    const pvc = () =>
      allocations.prepare(
        { ...base, method: "destroyFileSystem" },
        { method: "destroyFileSystem", args: { fileSystem: { id: name } } },
        {},
        pins,
        false,
      );
    // Idle teardown retains the pod handle but clears the limits. Reset and delete replay it.
    await setHandle(pod);
    await expect(retry(pod)).resolves.toBeUndefined();
    const foreign = randomUUID();
    await setHandle(foreign);
    await expect(retry(foreign)).rejects.toThrow();
    await setHandle(pod);
    // Failure before the PVC receipt leaves its allocation active. Retry both steps.
    expect(await pvc()).toBeDefined();
    await expect(retry(pod)).resolves.toBeUndefined();
    const workspace = await pvc();
    if (!workspace) throw Error("Missing workspace cleanup");
    await workspace.finish();
    await expect(retry(pod)).resolves.toBeUndefined();
    await expect(pvc()).resolves.toBeUndefined();
    await setHandle(null);
    const next = await allocations.prepare(
      { ...base, method: "createFileSystem" },
      { method: "createFileSystem", args: { name, limits } },
      {},
      pins,
      false,
    );
    if (!next) throw Error("Missing replacement workspace");
    await next.deps.bind(next.binding.generation, name, signal);
    await setHandle(pod);
    await expect(retry(pod)).rejects.toThrow();
    await setHandle(null);
    // The measured engine retires after current() but before the reservation transaction.
    const retire = vi.fn(async () => {
      await sql`UPDATE capybara.device_kubernetes_engines SET retired_at=now(),retired_reason='cluster_lost' WHERE engine_id=${engineId}`.execute(
        raw,
      );
    });
    await expect(create(retire)).rejects.toThrow();
    expect(retire).toHaveBeenCalledOnce();
    await sql`UPDATE capybara.device_provider_allocations SET state='retired' WHERE allocation_id=${next.binding.generation}`.execute(
      raw,
    );
    // Even a stale attestation cannot turn cluster loss into a PVC receipt.
    vi.spyOn(enrollment, "current").mockResolvedValue({ engineId, deploymentId });
    await expect(pvc()).rejects.toThrow();
    expect(
      await db
        .selectFrom("device_provider_allocations")
        .select("state")
        .where("org_id", "=", orgId)
        .where("device_id", "=", deviceId)
        .where("resource_role", "=", "instance")
        .execute(),
    ).toEqual([{ state: "retired" }]);

    // The old engine's retired pod is not a destruction receipt. After a reset,
    // the new engine can have a PVC but no instance reservation at all.
    const replacement = randomUUID();
    await sql`INSERT INTO capybara.device_kubernetes_engines(engine_id,deployment_id,cluster_uid,namespace,enrolled_by)
      VALUES(${replacement},${deploymentId},${randomUUID()},${namespace},'operator')`.execute(raw);
    vi.mocked(enrollment.current).mockResolvedValue({ engineId: replacement, deploymentId });
    const generation = args.fence.token + 2;
    const byName = (token = generation, resource = name) =>
      allocations.prepare(
        { ...base, method: "destroyByName" },
        { method: "destroyByName", args: { name: resource, fence: { token } } },
        {},
        pins,
        false,
      );
    const reset = () =>
      db
        .updateTable("device_instances")
        .where("org_id", "=", orgId)
        .where("device_id", "=", deviceId);
    await reset().set({ generation, fs_status: "none", fs_handle: null, fs_resets: 1 }).execute();
    await expect(byName()).rejects.toThrow();
    const fresh = await allocations.prepare(
      { ...base, method: "createFileSystem" },
      { method: "createFileSystem", args: { name, limits } },
      {},
      pins,
      false,
    );
    if (!fresh) throw Error("Missing new cluster workspace");
    await expect(byName()).resolves.toBeUndefined();
    await fresh.deps.bind(fresh.binding.generation, name, signal);
    await expect(byName()).resolves.toBeUndefined();
    await reset()
      .set({
        fs_status: "ready",
        fs_handle: JSON.stringify({ id: name }),
        generation: generation + 1,
      })
      .execute();
    const replay = () => byName(generation + 1);
    await expect(replay()).resolves.toBeUndefined();
    await expect(byName()).rejects.toThrow();
    await expect(byName(generation + 1, "cap-device-foreign")).rejects.toThrow();
    await expect(retry(pod)).rejects.toThrow();
    await reset().set({ fs_resets: 0 }).execute();
    await expect(replay()).rejects.toThrow();
    await reset().set({ fs_resets: 1 }).execute();
    await sql`UPDATE capybara.devices SET engine_unauthorized_at=now(),kubernetes_lost_allocation_id=${next.binding.generation}
        WHERE org_id=${orgId} AND id=${deviceId}`.execute(raw);
    await expect(replay()).rejects.toThrow();
    await sql`UPDATE capybara.devices SET engine_unauthorized_at=NULL,kubernetes_lost_allocation_id=NULL
        WHERE org_id=${orgId} AND id=${deviceId}`.execute(raw);
    const remove = await pvc();
    if (!remove) throw Error("Missing new cluster workspace cleanup");
    await remove.finish();
    await expect(replay()).resolves.toBeUndefined();
  });
});
