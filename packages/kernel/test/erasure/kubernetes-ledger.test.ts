import { randomUUID } from "node:crypto";
import { startTestPostgres, startTestRedis } from "@capybara-hq/testing";
import { Redis } from "ioredis";
import { sql } from "kysely";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { AutomationFirer } from "../../src/automations/fire.js";
import { AutomationStore } from "../../src/automations/store.js";
import { ConversationsService } from "../../src/conversations/conversations.service.js";
import { kernelDb } from "../../src/db/kernel-schema.js";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import { ConversationDevices } from "../../src/devices/conversation-devices.js";
import { DevicesService } from "../../src/devices/devices.service.js";
import { stopBinding } from "../../src/devices/grant-lifecycle.js";
import { GrantRepair } from "../../src/devices/grant-repair.js";
import { KubernetesCloudErasure } from "../../src/erasure/kubernetes-cloud-erasure.js";
import { DeviceKubernetesInventory } from "../../src/erasure/kubernetes-inventory.js";
import type { Cluster, KubernetesObjects, Listed } from "../../src/erasure/kubernetes-objects.js";
import { orgCatalogDrift } from "../../src/erasure/org-catalog.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { LockService } from "../../src/infra/lock/lock.service.js";
import { kernelMeter } from "../../src/infra/metrics/kernel-metrics.js";
import { KERNEL_MIGRATIONS_DIR } from "../../src/kernel.js";
import { createLogger } from "../../src/log.js";
import { hasKubernetesClusterLoss } from "../../src/sandbox/kubernetes/cluster-lost.js";
import { DeviceKubernetesEnrollment } from "../../src/sandbox/kubernetes/enrollment.js";
import { type DatabaseHandles, databaseHandles } from "../helpers/database.js";

let pg: Awaited<ReturnType<typeof startTestPostgres>>,
  rd: Awaited<ReturnType<typeof startTestRedis>>,
  redis: Redis,
  pool: ReturnType<typeof createDb>,
  h: DatabaseHandles,
  locks: LockService;
const log = createLogger("error");
const org = randomUUID(),
  device = randomUUID(),
  account = randomUUID(),
  deploymentId = randomUUID(),
  namespace = "capybara-devices",
  provider = "device-kubernetes";
const signal = new AbortController().signal;
beforeAll(async () => {
  pg = await startTestPostgres();
  rd = await startTestRedis();
  redis = new Redis(rd.url);
  locks = new LockService(redis, log);
  await migrate(pg.url, { schema: "capybara", dir: KERNEL_MIGRATIONS_DIR });
  pool = createDb(pg.url, 5);
  h = databaseHandles(pool, log);
  await sql`INSERT INTO capybara.orgs(id,slug,name,deleted_at) VALUES (${org},${org},'test',now())`.execute(
    pool,
  );
  await sql`INSERT INTO capybara.accounts(id,display_name) VALUES (${account},'test')`.execute(
    pool,
  );
});
afterAll(async () => {
  redis?.disconnect();
  await pool?.destroy();
  await pg?.stop();
  await rd?.stop();
});

function enrollment(handles = h) {
  const service = new DeviceKubernetesEnrollment(handles.db, handles.txHost, locks, {} as never);
  const measured = { clusterUid: randomUUID(), deploymentId, namespace };
  vi.spyOn(service, "measure").mockResolvedValue(measured);
  return { service, measured };
}
async function reserve(engine: string, role = "instance") {
  const id = randomUUID(),
    generation = randomUUID();
  await sql`INSERT INTO capybara.device_provider_allocations(org_id,allocation_id,device_id,provider,deployment_id,engine_id,profile_digest,resource_role,instance_generation,fence,credential_origin)
 VALUES(${org},${id},${device},${provider},${deploymentId},${engine},repeat('a',64),${role},${generation},1,'keyless')`.execute(
    pool,
  );
  return { id, generation };
}
async function pending(engine: string) {
  const { id } = await reserve(engine, "workspace"),
    route = randomUUID();
  await sql`INSERT INTO capybara.device_cleanup_routes VALUES (${route},${provider},${engine},${deploymentId},${Buffer.alloc(32)},'keyless')`.execute(
    pool,
  );
  await sql`INSERT INTO capybara.device_create_intents(org_id,allocation_id,source_id,provider,deployment_id,engine_id,instance_generation,resource_role,created_at,fence,route_version,credential_origin,request_digest,dispatch_lease,dispatch_until)
 SELECT org_id,allocation_id,allocation_id,provider,deployment_id::uuid,engine_id::uuid,instance_generation,resource_role,created_at,fence,${route},'keyless',${Buffer.alloc(32)},gen_random_uuid(),now()+interval '1 hour'
 FROM capybara.device_provider_allocations WHERE allocation_id=${id}`.execute(pool);
  return id;
}

it("allows keyless abandonment only for the exact lost engine, even during staging", async () => {
  expect(await orgCatalogDrift(h.db.db)).toBeUndefined();
  const engine = randomUUID(),
    id = await pending(engine);
  await sql`INSERT INTO capybara.device_erasure_passes(org_id) VALUES(${org})`.execute(pool);
  await sql`UPDATE capybara.device_erasure_passes SET phase='staging' WHERE org_id=${org}`.execute(
    pool,
  );
  const abandon = () =>
    sql`UPDATE capybara.device_create_intents SET phase='abandoned_unresolved' WHERE allocation_id=${id}`.execute(
      pool,
    );
  const insert = async (key: string, deployment: string, reason: string | null) =>
    sql`INSERT INTO capybara.device_kubernetes_engines(engine_id,deployment_id,cluster_uid,namespace,enrolled_by,retired_at,retired_reason) VALUES(${key},${deployment},'old',${namespace},'operator',${reason ? new Date() : null},${reason})`.execute(
      pool,
    );
  await insert(randomUUID(), deploymentId, "cluster_lost");
  await expect(abandon()).rejects.toThrow(/cluster loss/);
  await insert(engine, randomUUID(), "cluster_lost");
  await expect(abandon()).rejects.toThrow(/cluster loss/);
  await sql`UPDATE capybara.device_kubernetes_engines SET deployment_id=${deploymentId},retired_reason='reenrolled' WHERE engine_id=${engine}`.execute(
    pool,
  );
  await expect(abandon()).rejects.toThrow(/cluster loss/);
  await sql`UPDATE capybara.device_kubernetes_engines SET retired_at=null,retired_reason=null WHERE engine_id=${engine}`.execute(
    pool,
  );
  await expect(abandon()).rejects.toThrow(/cluster loss/);
  await sql`UPDATE capybara.device_kubernetes_engines SET retired_at=now(),retired_reason='cluster_lost' WHERE engine_id=${engine}`.execute(
    pool,
  );
  await expect(
    pool.transaction().execute(async (trx) => {
      await sql`SET LOCAL capybara.scope='org'`.execute(trx);
      await sql`UPDATE capybara.device_create_intents SET phase='abandoned_unresolved' WHERE allocation_id=${id}`.execute(
        trx,
      );
    }),
  ).rejects.toThrow(/cluster loss/);
  await abandon();
  await sql`UPDATE capybara.device_provider_allocations SET state='retired' WHERE allocation_id=${id}`.execute(
    pool,
  );
});

it.each(["orphan", "lookup", "recovery"])(
  "blocks plain enrollment on a standalone %s",
  async (kind) => {
    const engineId = randomUUID(),
      route = randomUUID(),
      version = randomUUID(),
      digest = Buffer.alloc(32),
      orphan = randomUUID();
    await sql`INSERT INTO capybara.device_kubernetes_engines(engine_id,deployment_id,cluster_uid,namespace,enrolled_by) VALUES(${engineId},${deploymentId},'prior',${namespace},'operator')`.execute(
      pool,
    );
    await sql`INSERT INTO capybara.device_cleanup_routes VALUES (${route},${provider},${engineId},${deploymentId},${Buffer.alloc(32)},'keyless')`.execute(
      pool,
    );
    await sql`INSERT INTO capybara.device_cleanup_digest_keys VALUES(${version},'fixture',${Buffer.alloc(32)})`.execute(
      pool,
    );
    if (kind === "orphan") {
      await pool.transaction().execute(async (trx) => {
        await sql`INSERT INTO capybara.device_orphan_records(orphan_id,cleanup_resource_id,reason,provider,deployment_id,engine_id) VALUES(${orphan},'resource','cluster_lost',${provider},${deploymentId},${engineId})`.execute(
          trx,
        );
        await sql`INSERT INTO capybara.device_orphan_expiry(orphan_id) VALUES(${orphan})`.execute(
          trx,
        );
      });
    } else if (kind === "lookup") {
      await sql`INSERT INTO capybara.device_cleanup_lookups(key_version,digest,allocation_id,provider,deployment_id,engine_id,instance_generation,resource_role,created_at,route_version,credential_origin,fence) VALUES(${version},${digest},gen_random_uuid(),${provider},${deploymentId},${engineId},gen_random_uuid(),'instance',now(),${route},'keyless',1)`.execute(
        pool,
      );
    } else {
      await sql`INSERT INTO capybara.device_cleanup_resources VALUES(${version},${digest},${provider},${engineId},${deploymentId},gen_random_uuid())`.execute(
        pool,
      );
      await sql`INSERT INTO capybara.device_cleanup_recovery(key_version,digest,route_version,credential_origin,fence,kubernetes_allocation_id) VALUES(${version},${digest},${route},'keyless',1,gen_random_uuid())`.execute(
        pool,
      );
    }
    const { service, measured } = enrollment();
    const { counts } = await service.state();
    expect(counts.devices).toBe(0);
    expect(counts[kind === "recovery" ? kind : kind === "lookup" ? "lookups" : "orphans"]).toBe(1);
    await expect(service.enroll(signal, { engineId, measured })).rejects.toThrow();
    await sql`UPDATE capybara.device_kubernetes_engines SET retired_at=now(),retired_reason='cluster_lost' WHERE engine_id=${engineId}`.execute(
      pool,
    );
  },
);

it.each(["default", "named", "list", "conversation", "chat", "group", "subject"])(
  "enrolls on demand through %s with a single database connection and rechecks before insert",
  async (kind) => {
    const ownerOrg = randomUUID();
    await sql`INSERT INTO capybara.orgs(id,slug,name) VALUES(${ownerOrg},${ownerOrg},'owner')`.execute(
      pool,
    );
    await sql`INSERT INTO capybara.memberships(org_id,account_id,role) VALUES(${ownerOrg},${account},'member')`.execute(
      pool,
    );
    const single = createDb(pg.url, 1, undefined, { connectTimeoutMs: 1500 });
    const handles = databaseHandles(single, log);
    const { service } = enrollment(handles);
    const entry = { plugin: provider, impl: {} };
    const devices: DevicesService = Object.assign(Object.create(DevicesService.prototype), {
      db: handles.db,
      txHost: handles.txHost,
      displayNames: { many: async () => new Map() },
      views: async () => [],
      kubernetes: service,
      config: {
        get: () => ({
          devices: { maxPersonal: 10, kubernetes: { namespace } },
          deployment: { id: deploymentId },
        }),
      },
      selection: {
        onInOrg: async () => [entry],
        defaultFor: async () => entry,
        provisioningPaused: async () => false,
      },
      publication: { assertCurrent: async () => {} },
      get: async (_org: string, _account: string, id: string) => ({ id }),
    });
    const agent = randomUUID(),
      task = randomUUID(),
      run = randomUUID(),
      connection = randomUUID();
    const agents = { get: vi.fn(async () => ({})) };
    const permissions = {
      lockInitial: vi.fn(async () => {}),
      defaultProfile: async () => "request-approval",
    };
    const binding = Object.assign(Object.create(ConversationDevices.prototype), {
      db: handles.db,
      txHost: handles.txHost,
      devices,
    });
    const conversations: ConversationsService = Object.assign(
      Object.create(ConversationsService.prototype),
      { db: handles.db, txHost: handles.txHost, devices: binding, agents, permissions },
    );
    const firer = Object.assign(Object.create(AutomationFirer.prototype), {
      kdb: handles.db,
      txHost: handles.txHost,
      conversations,
      store: new AutomationStore(),
    });
    const automate = ["chat", "group", "subject"].includes(kind);
    const plan = {
      mode: kind,
      task: {
        id: task,
        orgId: ownerOrg,
        accountId: account,
        agentId: agent,
        trigger: { kind: "event", source: "fixture" },
      },
      run: { id: run },
      thread: { connectionId: connection, chatId: "dm", threadKey: "", accountId: account },
      target: { chatId: "dm", chatType: "direct" },
      connectionId: connection,
      chatId: "group",
      subject: { kind: "item", id: "one", title: "Item" },
    };
    const create = () =>
      withOrgScope(ownerOrg, async () => {
        if (kind === "named")
          return (await devices.create(ownerOrg, account, { name: "test", provider })).id;
        if (kind === "list") return (await devices.list(ownerOrg, account)).defaultId;
        if (kind === "conversation")
          return (await conversations.create(ownerOrg, account, agent, {}, { source: "web" }))
            .deviceId;
        if (automate) {
          const id =
            kind === "chat"
              ? await firer.bindChat(plan)
              : kind === "group"
                ? await firer.openGroup(plan)
                : (await firer.bindSubject(plan)).conversationId;
          return (
            await sql<{
              device_id: string;
            }>`SELECT device_id FROM capybara.conversations WHERE id=${id}`.execute(pool)
          ).rows[0]?.device_id;
        }
        return devices.ensureDefault(ownerOrg, account);
      });
    try {
      if (automate || kind === "conversation") {
        await sql`INSERT INTO capybara.agents(id,org_id,visibility,owner_account_id,current_version) VALUES(${agent},${ownerOrg},'members',${account},1)`.execute(
          pool,
        );
        if (automate) {
          await sql`INSERT INTO capybara.channel_connections(id,org_id,plugin,name,agent_id,created_by) VALUES(${connection},${ownerOrg},'fake-im','bot',${agent},${account})`.execute(
            pool,
          );
          await sql`INSERT INTO capybara.automations(id,org_id,account_id,agent_id,name,prompt,trigger,mode) VALUES(${task},${ownerOrg},${account},${agent},'Task','Prompt','{"kind":"event"}','new')`.execute(
            pool,
          );
          await sql`INSERT INTO capybara.automation_runs(id,org_id,automation_id,trigger_key,status) VALUES(${run},${ownerOrg},${task},'fixture','pending')`.execute(
            pool,
          );
        }
        if (kind === "conversation") {
          await sql`INSERT INTO capybara.org_anonymous_accounts(org_id,account_id) VALUES(${ownerOrg},${account})`.execute(
            pool,
          );
          await create();
          await sql`DELETE FROM capybara.org_anonymous_accounts WHERE org_id=${ownerOrg}`.execute(
            pool,
          );
          binding.access = { usable: async () => ({ id: "explicit" }) };
          expect(await binding.forNew(ownerOrg, account, { deviceId: "explicit" })).toBe(
            "explicit",
          );
        }
        agents.get.mockRejectedValueOnce(new Error("agent denied"));
        await expect(create()).rejects.toThrow("agent denied");
        expect(service.measure).not.toHaveBeenCalled();
      }
      if (kind === "named") {
        await expect(
          withOrgScope(ownerOrg, () =>
            devices.create(ownerOrg, randomUUID(), { name: "denied", provider }),
          ),
        ).rejects.toMatchObject({ code: "org.not_found" });
        entry.plugin = "device-docker";
        await withOrgScope(ownerOrg, () =>
          devices.create(ownerOrg, account, { name: "docker", provider: entry.plugin }),
        );
        entry.plugin = provider;
        expect(service.measure).not.toHaveBeenCalled();
      }
      vi.mocked(service.measure).mockRejectedValueOnce(new Error("private attestation detail"));
      await expect(create()).rejects.toMatchObject({
        code: "device.unavailable",
        message: expect.not.stringContaining("private"),
      });
      expect(service.measure).toHaveBeenCalledTimes(1);
      expect((await service.state()).engineId).toBeNull();
      const current = service.current.bind(service);
      vi.spyOn(service, "current").mockImplementationOnce(async (signal) => {
        const stale = await current(signal);
        await sql`UPDATE capybara.device_kubernetes_engines SET retired_at=now(),retired_reason='reenrolled' WHERE engine_id=${stale.engineId}`.execute(
          pool,
        );
        return stale;
      });
      await expect(create()).rejects.toMatchObject({ code: "device.unavailable" });
      expect((await service.state()).counts.devices).toBe(0);
      if (kind === "conversation" || automate) {
        permissions.lockInitial.mockRejectedValueOnce(new Error("rollback binding"));
        await expect(create()).rejects.toThrow("rollback binding");
        expect((await service.state()).counts.devices).toBe(0);
      }
      const [id, concurrent] = await Promise.all([create(), automate ? create() : undefined]);
      if (automate) {
        expect(concurrent).toBe(id);
        const calls = vi.mocked(service.measure).mock.calls.length;
        expect(await create()).toEqual(id);
        expect(service.measure).toHaveBeenCalledTimes(calls);
        expect(
          (await sql`SELECT FROM capybara.conversations WHERE org_id=${ownerOrg}`.execute(pool))
            .rows,
        ).toHaveLength(1);
      }
      if (kind === "default" || kind === "list" || kind === "conversation") {
        const before = vi.mocked(service.measure).mock.calls.length;
        expect(await create()).toBe(id);
        expect(service.measure).toHaveBeenCalledTimes(before);
      }
      expect(id).toBeTruthy();
      const { engineId } = await service.state();
      expect(engineId).toBeTruthy();
      expect(
        (await sql`SELECT provider FROM capybara.devices WHERE id=${id}`.execute(pool)).rows,
      ).toEqual([{ provider }]);
      await sql`UPDATE capybara.device_kubernetes_engines SET retired_at=now(),retired_reason='reenrolled' WHERE engine_id=${engineId}`.execute(
        pool,
      );
      await expect(service.current(signal)).rejects.toThrow();
    } finally {
      await single.destroy();
      await sql`DELETE FROM capybara.conversations WHERE org_id=${ownerOrg}`.execute(pool);
      await sql`UPDATE capybara.device_kubernetes_engines SET retired_at=now(),retired_reason='reenrolled' WHERE retired_at IS NULL`.execute(
        pool,
      );
      await sql`DELETE FROM capybara.devices WHERE org_id=${ownerOrg}`.execute(pool);
    }
  },
);

it("serializes first enrollment and rolls loss back on failure before retiring without settling", async () => {
  const { service, measured } = enrollment();
  const [one, two] = await Promise.all([service.current(signal), service.current(signal)]);
  expect(one).toEqual(two);
  expect(
    (
      await sql`SELECT FROM capybara.audit_events WHERE action='device_kubernetes.enrolled' AND target=${one.engineId}`.execute(
        pool,
      )
    ).rows,
  ).toHaveLength(1);
  const { engineId } = one;
  await sql`INSERT INTO capybara.devices(id,org_id,owner_kind,owner_account_id,provider,deleted_at) VALUES (${device},${org},'personal',${account},${provider},now())`.execute(
    pool,
  );
  await expect(service.enroll(signal, { engineId, measured })).rejects.toThrow();
  const { id } = await reserve(engineId),
    pod = randomUUID(),
    intent = await pending(engineId);
  await sql`INSERT INTO capybara.device_instances(org_id,device_id,provider,status,handle,generation,fs_status) VALUES(${org},${device},${provider},'running',${JSON.stringify({ id: pod })},1,'ready')`.execute(
    pool,
  );
  const pin = () =>
    sql`UPDATE capybara.device_provider_allocations SET kubernetes_incarnation='pinned' WHERE allocation_id=${id}`.execute(
      pool,
    );
  await expect(pin()).rejects.toThrow();
  await sql`UPDATE capybara.device_provider_allocations SET state='bound',engine_resource_id=${pod} WHERE allocation_id=${id}`.execute(
    pool,
  );
  await pin();
  await sql`INSERT INTO capybara.device_work_bindings(id,org_id,device_id,account_id,instance_id,tag,required_scope,status,kubernetes_allocation_id) VALUES(gen_random_uuid(),${org},${device},${account},${pod},'tag','{}','running',${id})`.execute(
    pool,
  );
  await sql`INSERT INTO capybara.device_provider_stop_evidence(org_id,device_id,source_kind,source_id,target_kind,target_id,allocation_id,stop_owed_at) VALUES(${org},${device},'operation','op','tag','tag',${id},now())`.execute(
    pool,
  );
  const next = enrollment();
  const confirm = {
    engineId,
    measured: next.measured,
    lost: `${measured.clusterUid} ${namespace}`,
  };
  await expect(next.service.enroll(signal, { ...confirm, lost: "wrong" })).rejects.toThrow();
  await sql`ALTER TABLE capybara.audit_events ADD CONSTRAINT fail_loss CHECK(action<>'device_kubernetes.cluster_lost')`.execute(
    pool,
  );
  await expect(next.service.enroll(signal, confirm)).rejects.toThrow(/fail_loss/);
  expect((await service.state()).engineId).toBe(engineId);
  expect(
    (
      await sql`SELECT state FROM capybara.device_provider_allocations WHERE allocation_id=${id}`.execute(
        pool,
      )
    ).rows,
  ).toEqual([{ state: "bound" }]);
  await sql`ALTER TABLE capybara.audit_events DROP CONSTRAINT fail_loss`.execute(pool);
  expect((await next.service.enroll(signal, confirm)).engineId).not.toBe(engineId);
  expect(await hasKubernetesClusterLoss(h.db.db, org, device)).toBe(true);
  expect(await hasKubernetesClusterLoss(h.db.db, randomUUID(), device)).toBe(false);
  expect(await hasKubernetesClusterLoss(h.db.db, org, randomUUID())).toBe(false);
  await expect(
    pool.transaction().execute(async (trx) => {
      await sql`UPDATE capybara.devices SET kubernetes_lost_allocation_id=gen_random_uuid() WHERE id=${device}`.execute(
        trx,
      );
      expect(await hasKubernetesClusterLoss(kernelDb(trx), org, device)).toBe(false);
      throw new Error("restore marker");
    }),
  ).rejects.toThrow("restore marker");
  expect(
    (
      await sql`SELECT FROM capybara.device_provider_allocations WHERE engine_id=${engineId} AND state<>'retired'`.execute(
        pool,
      )
    ).rows,
  ).toHaveLength(0);
  expect(
    (
      await sql`SELECT phase FROM capybara.device_create_intents WHERE allocation_id=${intent}`.execute(
        pool,
      )
    ).rows,
  ).toEqual([{ phase: "abandoned_unresolved" }]);
  expect(
    (
      await sql`SELECT retired_at,settled_at FROM capybara.device_provider_stop_evidence WHERE allocation_id=${id}`.execute(
        pool,
      )
    ).rows,
  ).toEqual([{ retired_at: expect.any(Date), settled_at: null }]);
  expect(
    (
      await sql`SELECT FROM capybara.device_orphan_records WHERE engine_id=${engineId} AND reason='cluster_lost'`.execute(
        pool,
      )
    ).rows,
  ).toHaveLength(3);
  expect(
    (
      await sql`SELECT FROM capybara.audit_events WHERE action='device_kubernetes.cluster_lost'`.execute(
        pool,
      )
    ).rows,
  ).toHaveLength(1);
  expect(
    (
      await sql`SELECT FROM capybara.devices d JOIN capybara.device_instances i ON i.device_id=d.id WHERE d.id=${device} AND d.engine_unauthorized_at IS NOT NULL AND i.fs_status='lost' AND i.handle IS NULL`.execute(
        pool,
      )
    ).rows,
  ).toHaveLength(1);
});

function inventoryFixture(engineId: string) {
  const items: Listed[] = [];
  const remove = vi.fn(async (_item: Listed) => {});
  const cluster: Cluster = {
    engineId,
    deploymentId,
    namespace,
    list: async () => items,
    hasPods: async () => false,
    remove,
  };
  const objects = {
    visit: async (
      _engine: string,
      _deployment: string,
      _signal: AbortSignal,
      fn: (cluster: Cluster) => Promise<unknown>,
    ) => fn(cluster),
  } as KubernetesObjects;
  const add = (
    kind: Listed["kind"],
    name: string,
    allocation: string,
    role: string,
    generation?: string,
  ) => {
    const item: Listed = {
      kind,
      meta: {
        uid: randomUUID(),
        name,
        namespace,
        resourceVersion: "1",
        labels: {
          "capybara.dev/deployment": deploymentId,
          "capybara.dev/owner": "kernel",
          "capybara.dev/allocation": allocation,
          "capybara.dev/device": device,
          "capybara.dev/role": role,
          ...(generation && { "capybara.dev/generation": generation, "capybara.dev/fence": "1" }),
        },
      },
    };
    items.push(item);
    return item;
  };
  return { items, add, remove, cluster, objects };
}
async function current() {
  const { service } = enrollment();
  const state = await service.state();
  return state.engineId ?? (await service.current(signal)).engineId;
}
it("requires two durable sightings, preserves live objects and never replays an uncertain delete", async () => {
  const engineId = await current();
  const dead = await reserve(engineId),
    live = await reserve(engineId),
    fs = await reserve(engineId, "workspace");
  await sql`UPDATE capybara.device_provider_allocations SET state='retired' WHERE allocation_id IN (${dead.id},${fs.id})`.execute(
    pool,
  );
  const fake = inventoryFixture(engineId);
  const name = `cap-device-${device}`;
  const pod = fake.add("pod", `${name}-g${dead.generation}`, dead.id, "instance", dead.generation);
  const egress = fake.add("pod", `${name}-egress`, dead.id, "egress", dead.generation);
  egress.meta.labels = { ...egress.meta.labels, "capybara.dev/rules": `r${"a".repeat(43)}r` };
  const p1 = fake.add("networkpolicy", name, dead.id, "policy");
  const p2 = fake.add("networkpolicy", `${name}-egress`, dead.id, "policy");
  const pvc = fake.add("pvc", name, fs.id, "filesystem");
  fake.add("pod", `${name}-g${live.generation}`, live.id, "instance", live.generation);
  fake.add("networkpolicy", name, randomUUID(), "policy");
  fake.add("pod", "malformed", dead.id, "instance", dead.generation);
  fake.cluster.hasPods = async () => true;
  const sweep = () =>
    new DeviceKubernetesInventory(h.db, h.txHost, locks, log, fake.objects).run(signal);
  const meter = kernelMeter(),
    counter = meter.createCounter.bind(meter),
    add = vi.fn();
  const spy = vi
    .spyOn(meter, "createCounter")
    .mockImplementation((name, options) =>
      name === "capybara.device.kubernetes.unknown_objects" ? { add } : counter(name, options),
    );
  try {
    await sweep();
    expect(add).toHaveBeenCalledTimes(2);
  } finally {
    spy.mockRestore();
  }
  await sweep();
  expect(fake.remove).not.toHaveBeenCalled();
  expect(
    (
      await sql`UPDATE capybara.device_kubernetes_inventory_sightings SET first_seen_at=now()-interval '11 minutes' WHERE org_id=${org} RETURNING object_uid`.execute(
        pool,
      )
    ).rows,
  ).toHaveLength(5);
  fake.remove.mockRejectedValueOnce(new Error("lost response"));
  await sweep();
  expect(fake.remove.mock.calls.map(([item]) => item)).toEqual([pod, egress, p1, p2]);
  fake.cluster.hasPods = async () => false;
  await sweep();
  expect(fake.remove.mock.calls.map(([item]) => item)).toEqual([pod, egress, p1, p2, pvc]);
  expect(
    (
      await sql`SELECT phase,attempts FROM capybara.device_kubernetes_inventory_sightings WHERE object_uid=${pod.meta.uid}`.execute(
        pool,
      )
    ).rows,
  ).toEqual([{ phase: "outcome_unknown", attempts: 1 }]);
});

it("requires terminal allocations and treats retired stop evidence as clear without claiming settlement", async () => {
  const engineId = await current(),
    a = await reserve(engineId),
    fake = inventoryFixture(engineId);
  const pod = fake.add(
    "pod",
    `cap-device-${device}-g${a.generation}`,
    a.id,
    "instance",
    a.generation,
  );
  const host = new KubernetesCloudErasure(h.db, fake.objects);
  const target = {
    provider: "device-kubernetes" as const,
    credential_origin: "keyless" as const,
    credential_version: null,
    engine_id: engineId,
    deployment_id: deploymentId,
    allocationId: a.id,
    engine_resource_id: pod.meta.uid,
    route_version: randomUUID(),
    e2b_private_policy: null,
    endpoint_digest: Buffer.alloc(32),
    fence: "1",
  };
  const access = { signal, credential: null };
  await expect(host.inspect(target, access)).rejects.toThrow();
  await sql`UPDATE capybara.device_provider_allocations SET state='retired' WHERE allocation_id=${a.id}`.execute(
    pool,
  );
  await sql`INSERT INTO capybara.device_provider_stop_evidence(org_id,device_id,source_kind,source_id,target_kind,target_id,allocation_id,stop_owed_at) VALUES(${org},${device},'operation','op2','tag','tag',${a.id},now())`.execute(
    pool,
  );
  expect(await host.inspect(target, access)).toBeUndefined();
  await sql`UPDATE capybara.device_provider_stop_evidence SET retired_at=now() WHERE allocation_id=${a.id}`.execute(
    pool,
  );
  expect(await host.inspect(target, access)).toMatchObject({
    state: "running",
    dependenciesCleared: true,
  });
  await host.stop(target, access);
  expect(fake.remove).toHaveBeenCalledWith(pod);
  pod.meta.deletionTimestamp = new Date().toISOString();
  expect(await host.inspect(target, access)).toBeUndefined();
  fake.items.length = 0;
  expect(await host.inspect(target, access)).toMatchObject({
    state: "absent",
    inventory: "kubernetes_pods_pvcs_policies",
  });
  fake.cluster.list = async () => {
    throw new Error("expired cursor");
  };
  await expect(host.inspect(target, access)).rejects.toThrow(/expired cursor/);
});

it("retains the original recovery allocation and strands both lookup and resource on cluster loss", async () => {
  const engine = await current(),
    route = randomUUID(),
    version = randomUUID(),
    original = randomUUID(),
    resource = randomUUID();
  await sql`INSERT INTO capybara.device_cleanup_routes VALUES (${route},${provider},${engine},${deploymentId},${Buffer.alloc(32)},'keyless')`.execute(
    pool,
  );
  await sql`INSERT INTO capybara.device_cleanup_digest_keys VALUES(${version},'fixture',${Buffer.alloc(32)})`.execute(
    pool,
  );
  const digest = Buffer.alloc(32, 1);
  await sql`INSERT INTO capybara.device_cleanup_resources VALUES(${version},${digest},${provider},${engine},${deploymentId},${resource})`.execute(
    pool,
  );
  const recovery = (id: string | null, e2b: string | null) =>
    sql`INSERT INTO capybara.device_cleanup_recovery(key_version,digest,route_version,credential_origin,fence,kubernetes_allocation_id,e2b_allocation_id) VALUES(${version},${digest},${route},'keyless',1,${id},${e2b})`.execute(
      pool,
    );
  await expect(recovery(null, null)).rejects.toThrow();
  await expect(recovery(original, randomUUID())).rejects.toThrow();
  await recovery(original, null);
  await expect(
    sql`UPDATE capybara.device_cleanup_recovery SET kubernetes_allocation_id=gen_random_uuid() WHERE key_version=${version}`.execute(
      pool,
    ),
  ).rejects.toThrow();
  await sql`INSERT INTO capybara.device_cleanup_lookups(key_version,digest,allocation_id,provider,deployment_id,engine_id,instance_generation,resource_role,created_at,route_version,credential_origin,fence) VALUES(${version},${Buffer.alloc(32, 2)},gen_random_uuid(),${provider},${deploymentId},${engine},gen_random_uuid(),'workspace',now(),${route},'keyless',1)`.execute(
    pool,
  );
  const { service, measured } = enrollment();
  expect((await service.state()).counts).toMatchObject({ resources: 1, recovery: 1, lookups: 1 });
  await expect(service.enroll(signal, { engineId: engine, measured })).rejects.toThrow();
  const row = await h.db
    .selectFrom("device_kubernetes_engines")
    .selectAll()
    .where("engine_id", "=", engine)
    .executeTakeFirstOrThrow();
  const lookup = Buffer.alloc(32, 3),
    promoted = Buffer.alloc(32, 4);
  await sql`INSERT INTO capybara.device_cleanup_lookups(key_version,digest,allocation_id,provider,deployment_id,engine_id,instance_generation,resource_role,created_at,route_version,credential_origin,fence) VALUES(${version},${lookup},gen_random_uuid(),${provider},${deploymentId},${engine},gen_random_uuid(),'workspace',now(),${route},'keyless',1)`.execute(
    pool,
  );
  let loss: ReturnType<typeof service.enroll> | undefined;
  await pool.transaction().execute(async (trx) => {
    await sql`SELECT FROM capybara.device_cleanup_lookups WHERE key_version=${version} AND digest=${lookup} FOR UPDATE`.execute(
      trx,
    );
    loss = service.enroll(signal, {
      engineId: engine,
      measured,
      lost: `${row.cluster_uid} ${row.namespace}`,
    });
    await waitForBlocked(kernelDb(trx));
    await sql`INSERT INTO capybara.device_cleanup_resources VALUES(${version},${promoted},${provider},${engine},${deploymentId},${randomUUID()})`.execute(
      trx,
    );
    await sql`INSERT INTO capybara.device_cleanup_recovery(key_version,digest,route_version,credential_origin,fence,kubernetes_allocation_id)
      SELECT key_version,${promoted},route_version,credential_origin,fence,allocation_id FROM capybara.device_cleanup_lookups WHERE key_version=${version} AND digest=${lookup}`.execute(
      trx,
    );
    await sql`DELETE FROM capybara.device_cleanup_lookups WHERE key_version=${version} AND digest=${lookup}`.execute(
      trx,
    );
  });
  await loss;
  expect(
    (
      await sql`SELECT FROM capybara.device_cleanup_resources WHERE key_version=${version} UNION ALL SELECT FROM capybara.device_cleanup_lookups WHERE key_version=${version}`.execute(
        pool,
      )
    ).rows,
  ).toHaveLength(0);
  expect(
    (
      await sql`SELECT FROM capybara.device_orphan_records WHERE engine_id=${engine} AND cleanup_resource_id=${resource} AND reason='cluster_lost'`.execute(
        pool,
      )
    ).rows,
  ).toHaveLength(1);
});

async function waitForBlocked(db: ReturnType<typeof kernelDb>) {
  await vi.waitFor(async () => {
    expect(
      (
        await sql`SELECT FROM pg_stat_activity WHERE pg_backend_pid()=ANY(pg_blocking_pids(pid))`.execute(
          db,
        )
      ).rows,
    ).not.toHaveLength(0);
  });
}
it.each(["cluster_lost", "reenrolled"])(
  "keeps late stop evidence unverified after %s",
  async (reason) => {
    const engine = randomUUID(),
      source = randomUUID();
    await sql`INSERT INTO capybara.device_kubernetes_engines(engine_id,deployment_id,cluster_uid,namespace,enrolled_by,retired_at,retired_reason) VALUES(${engine},${deploymentId},'old',${namespace},'operator',now(),'reenrolled')`.execute(
      pool,
    );
    const { id } = await reserve(engine);
    await sql`INSERT INTO capybara.devices(id,org_id,owner_kind,owner_account_id,provider,deleted_at) VALUES (${device},${org},'personal',${account},${provider},now()) ON CONFLICT DO NOTHING`.execute(
      pool,
    );
    await sql`INSERT INTO capybara.device_work_bindings(id,org_id,device_id,account_id,instance_id,service,placement_id,tree_id,required_scope,status,kubernetes_allocation_id)
    VALUES(${source},${org},${device},${account},gen_random_uuid(),'service','placement','tree','{}','running',${id})`.execute(
      pool,
    );
    const add = vi.fn(async () => true);
    let late: Promise<unknown> | undefined;
    await pool.transaction().execute(async (trx) => {
      await sql`SELECT FROM capybara.device_provider_allocations WHERE allocation_id=${id} FOR UPDATE`.execute(
        trx,
      );
      await sql`UPDATE capybara.device_kubernetes_engines SET retired_reason=${reason} WHERE engine_id=${engine}`.execute(
        trx,
      );
      await sql`UPDATE capybara.device_provider_allocations SET state='retired' WHERE allocation_id=${id}`.execute(
        trx,
      );
      late = pool.transaction().execute(async (t) => {
        const db = kernelDb(t);
        const binding = await db
          .selectFrom("device_work_bindings")
          .selectAll()
          .where("id", "=", source)
          .where("org_id", "=", org)
          .forUpdate()
          .executeTakeFirstOrThrow();
        await stopBinding(db, { add }, binding, "revoked");
      });
      await waitForBlocked(kernelDb(trx));
    });
    await late;
    const repair = new GrantRepair(
      {} as never,
      locks,
      log,
      h.db,
      h.txHost,
      { add } as never,
      {} as never,
    );
    await sql`UPDATE capybara.device_work_bindings SET updated_at=now()-interval '2 minutes' WHERE id=${source}`.execute(
      pool,
    );
    await withOrgScope(org, () => repair.repair(org));
    expect(
      (
        await sql`SELECT status,stopped_at FROM capybara.device_work_bindings WHERE id=${source}`.execute(
          pool,
        )
      ).rows,
    ).toEqual([{ status: "stopping", stopped_at: null }]);
    expect(add).toHaveBeenCalledTimes(reason === "cluster_lost" ? 0 : 2);
    expect(
      (
        await sql`SELECT retired_at,settled_at FROM capybara.device_provider_stop_evidence WHERE allocation_id=${id}`.execute(
          pool,
        )
      ).rows,
    ).toEqual([
      { retired_at: reason === "cluster_lost" ? expect.any(Date) : null, settled_at: null },
    ]);
  },
);
