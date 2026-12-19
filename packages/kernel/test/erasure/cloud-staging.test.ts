import { randomUUID } from "node:crypto";
import { startTestPostgres } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { createKeyring } from "../../src/ctx/secrets.js";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import { CloudKeys } from "../../src/erasure/cloud-keys.js";
import type { CloudRecovery } from "../../src/erasure/cloud-recovery.js";
import type { CloudSchedule } from "../../src/erasure/cloud-schedule.js";
import { CloudStaging } from "../../src/erasure/cloud-staging.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { cloudRoleProblem } from "../../src/infra/database/rls-role.js";
import { KERNEL_MIGRATIONS_DIR } from "../../src/kernel.js";
import { configOf, handlesFor } from "../helpers/identity.js";
import { migrateThrough } from "../migrations/migrate-through.js";

let pg: Awaited<ReturnType<typeof startTestPostgres>>, db: ReturnType<typeof createDb>;
const ring = createKeyring(Buffer.alloc(32, 9), []);
beforeAll(async () => {
  pg = await startTestPostgres();
  await migrateThrough(pg.url, "0282");
  db = createDb(pg.url, 5);
  expect(
    (
      await sql`SELECT proacl FROM pg_proc WHERE oid='capybara.device_cleanup_platform_scope()'::regprocedure`.execute(
        db,
      )
    ).rows,
  ).toEqual([{ proacl: null }]);
  expect(await cloudRoleProblem(db)).toBeTruthy();
  await migrate(pg.url, { schema: "capybara", dir: KERNEL_MIGRATIONS_DIR });
});
afterAll(async () => {
  await db?.destroy();
  await pg?.stop();
});
async function fixture(identified: boolean, owned = false) {
  const org = randomUUID(),
    id = randomUUID(),
    route = randomUUID(),
    deployment = randomUUID(),
    engine = randomUUID(),
    resource = randomUUID();
  await sql`INSERT INTO capybara.orgs(id,slug,name,deleted_at) VALUES (${org},${org},'test',now()-interval '60 days')`.execute(
    db,
  );
  await sql`INSERT INTO capybara.data_erasure_requests(kind,target_id,org_id,stage) VALUES ('org',${org},${org},'objects')`.execute(
    db,
  );
  const { db: kernel, txHost } = handlesFor(db);
  const keys = new CloudKeys(kernel, ring, txHost);
  const version = owned ? randomUUID() : null;
  const origin = owned ? "org" : "keyless";
  const cipher = version
    ? await withOrgScope(org, () =>
        txHost.run(() =>
          keys.sealOrg(
            { org_id: org, allocation_id: id, org_version: version, route_version: route },
            Buffer.from("owned-fixture"),
          ),
        ),
      )
    : null;
  await sql`INSERT INTO capybara.device_cleanup_routes VALUES (${route},'device-docker',${engine},${deployment},${Buffer.alloc(32)},${origin})`.execute(
    db,
  );
  await sql`INSERT INTO capybara.device_provider_allocations(org_id,allocation_id,device_id,provider,deployment_id,engine_id,profile_digest,resource_role,instance_generation,fence,credential_origin,cleanup_credential_ref)
 VALUES(${org},${id},${org},'device-docker',${deployment},${engine},repeat('a',64),'instance',gen_random_uuid(),1,${origin},${version})`.execute(
    db,
  );
  await sql`INSERT INTO capybara.device_create_intents(org_id,allocation_id,source_id,provider,deployment_id,engine_id,instance_generation,resource_role,created_at,fence,route_version,credential_origin,org_key_owner,org_version,org_ciphertext,request_digest,dispatch_lease,dispatch_until)
 SELECT org_id,allocation_id,allocation_id,provider,deployment_id::uuid,engine_id::uuid,instance_generation,resource_role,created_at,fence,${route},${origin},${owned ? org : null},${version},${cipher},${Buffer.alloc(32)},gen_random_uuid(),now()+interval '1 hour'
 FROM capybara.device_provider_allocations WHERE allocation_id=${id}`.execute(db);
  await sql`UPDATE capybara.device_create_intents SET dispatched_at=now() WHERE allocation_id=${id}`.execute(
    db,
  );
  if (identified) {
    await sql`UPDATE capybara.device_create_intents SET phase='identified',engine_resource_id=${resource} WHERE allocation_id=${id}`.execute(
      db,
    );
    await sql`UPDATE capybara.device_provider_allocations SET state='bound',engine_resource_id=${resource} WHERE allocation_id=${id}`.execute(
      db,
    );
  }
  const due = vi.fn(async () => {});
  const run = vi.fn(async () => {
    expect(txHost.current()).toBeUndefined();
  });
  const orgLookup = vi.fn(async () => {
    expect(txHost.current()).toBeUndefined();
    return undefined;
  });
  const stage = new CloudStaging(
    kernel,
    txHost,
    configOf({ storage: { purgeDeletedOrgsAfterDays: 30 } }) as never,
    new CloudKeys(kernel, ring, txHost),
    { due } as unknown as CloudSchedule,
    { run, orgLookup } as unknown as CloudRecovery,
  );
  const step = () => withOrgScope(org, () => txHost.run(() => stage.step(org)));
  return { org, id, resource, keys, step, run, due, orgLookup, txHost };
}
it("refuses staging outside an irreversible org erasure", async () => {
  const f = await fixture(true);
  await sql`UPDATE capybara.orgs SET deleted_at=now() WHERE id=${f.org}`.execute(db);
  await expect(f.step()).rejects.toThrow();
  await sql`UPDATE capybara.orgs SET deleted_at=NULL WHERE id=${f.org}`.execute(db);
  await expect(f.step()).rejects.toThrow();
  expect(f.due).not.toHaveBeenCalled();
});
it("clears implicit PUBLIC access and stages only after the ACL check", async () => {
  expect(await cloudRoleProblem(db)).toBeUndefined();
  const f = await fixture(true);
  const action = await f.step();
  expect(f.run).not.toHaveBeenCalled();
  await withOrgScope(f.org, () => action?.());
  expect(f.run).toHaveBeenCalledTimes(1);
  expect(f.due).toHaveBeenCalledTimes(2);
  expect(await f.step()).toBeUndefined();
  expect(
    (
      await sql`SELECT FROM capybara.device_cleanup_resources WHERE engine_resource_id=${f.resource}`.execute(
        db,
      )
    ).rows,
  ).toHaveLength(1);
});
it("keeps a lost keyless reply lookup-only with no guessed resource", async () => {
  const f = await fixture(false);
  const lookup = await f.step();
  await withOrgScope(f.org, () => lookup?.());
  expect(f.orgLookup).toHaveBeenCalledOnce();
  const action = await f.step();
  await withOrgScope(f.org, () => action?.());
  expect(
    (await sql`SELECT FROM capybara.device_cleanup_lookups WHERE allocation_id=${f.id}`.execute(db))
      .rows,
  ).toHaveLength(1);
  expect(
    (
      await sql`SELECT FROM capybara.device_orphan_candidates WHERE allocation_id=${f.id}`.execute(
        db,
      )
    ).rows,
  ).toHaveLength(0);
});

it("rolls back a failed handoff with the source, registry and scheduling intact", async () => {
  const f = await fixture(true);
  f.due.mockRejectedValueOnce(new Error("outbox"));
  await expect(f.step()).rejects.toThrow("outbox");
  expect(
    (
      await sql`SELECT phase FROM capybara.device_create_intents WHERE allocation_id=${f.id}`.execute(
        db,
      )
    ).rows,
  ).toEqual([{ phase: "identified" }]);
  expect(
    (
      await sql`SELECT FROM capybara.device_cleanup_resources WHERE engine_resource_id=${f.resource}`.execute(
        db,
      )
    ).rows,
  ).toEqual([]);
  await f.step();
  expect(
    (
      await sql`SELECT FROM capybara.device_cleanup_resources WHERE engine_resource_id=${f.resource}`.execute(
        db,
      )
    ).rows,
  ).toHaveLength(1);
});

it("does not convert an unverified source into a stopped receipt", async () => {
  const f = await fixture(true);
  await sql`INSERT INTO capybara.device_provider_stop_evidence(org_id,device_id,source_kind,source_id,target_kind,target_id,allocation_id)
 VALUES(${f.org},${f.org},'operation','original','instance',${f.resource},${f.id})`.execute(db);
  await f.step();
  expect(
    (
      await sql`SELECT settled_at, retired_at IS NOT NULL AS retired FROM capybara.device_provider_stop_evidence WHERE allocation_id=${f.id}`.execute(
        db,
      )
    ).rows,
  ).toEqual([{ settled_at: null, retired: true }]);
});

it("abandons an unresolved org credential only at terminal staging without deployment escrow", async () => {
  const f = await fixture(false, true);
  const lookup = await f.step();
  expect(
    (
      await sql`SELECT FROM capybara.device_orphan_candidates WHERE allocation_id=${f.id}`.execute(
        db,
      )
    ).rows,
  ).toHaveLength(0);
  await withOrgScope(f.org, () => lookup?.());
  await f.step();
  expect(
    (
      await sql`SELECT FROM capybara.device_orphan_candidates WHERE allocation_id=${f.id}`.execute(
        db,
      )
    ).rows,
  ).toHaveLength(1);
  expect(
    (await sql`SELECT FROM capybara.device_cleanup_lookups WHERE allocation_id=${f.id}`.execute(db))
      .rows,
  ).toHaveLength(0);
  expect(f.due).not.toHaveBeenCalled();
  expect(
    (
      await sql`SELECT phase FROM capybara.device_create_intents WHERE allocation_id=${f.id}`.execute(
        db,
      )
    ).rows,
  ).toEqual([{ phase: "abandoned_unresolved" }]);
});
it("pins a sealed org version only within the irreversible staging transaction", async () => {
  const f = await fixture(true, true);
  const escrow = () =>
    sql`SELECT r.ciphertext FROM capybara.device_cleanup_recovery r JOIN capybara.device_cleanup_resources USING (key_version,digest) WHERE engine_resource_id=${f.resource}`.execute(
      db,
    );
  expect((await escrow()).rows).toHaveLength(0);
  await f.step();
  expect((await escrow()).rows).toEqual([{ ciphertext: expect.any(Buffer) }]);
});

it("preserves scope and unrelated device blockers after an exact deployment handoff", async () => {
  const { orgDeviceBlocker } = await import("../../src/erasure/device-cleanup.js");
  const f = await fixture(true);
  const account = randomUUID();
  await sql`INSERT INTO capybara.accounts(id,display_name) VALUES (${account},'Fixture')`.execute(
    db,
  );
  await sql`INSERT INTO capybara.devices(id,org_id,owner_kind,owner_account_id,provider) VALUES (${f.org},${f.org},'personal',${account},'device-docker')`.execute(
    db,
  );
  await sql`INSERT INTO capybara.device_instances(org_id,device_id,provider,status,handle,generation)
 VALUES (${f.org},${f.org},'device-docker','running',${JSON.stringify({ id: f.resource })},1)`.execute(
    db,
  );
  const blocked = () => withOrgScope(f.org, () => orgDeviceBlocker(handlesFor(db).db.db, f.org));
  expect(await blocked()).toBe("device-destruction-unverified");
  await f.step();
  await f.step();
  await f.step();
  expect(await blocked()).toBeUndefined();
  expect(
    (await sql`SELECT files_destroyed_at FROM capybara.devices WHERE id=${f.org}`.execute(db)).rows,
  ).toEqual([{ files_destroyed_at: null }]);
  await sql`INSERT INTO capybara.device_instances(org_id,device_id,provider,status,handle,generation) VALUES (${f.org},${f.org},'device-docker','running','{"id":"replacement"}',2)`.execute(
    db,
  );
  expect(await blocked()).toBe("device-destruction-unverified");
});

it("samples registry bytes without identifiers and retains every spent digest", async () => {
  const { CloudSweep } = await import("../../src/erasure/cloud-sweep.js");
  const { LOCKED_JOB_BODY } = await import("../../src/infra/schedule/locked-tick.js");
  const { kernelMeter } = await import("../../src/infra/metrics/kernel-metrics.js");
  const { db: kernel, txHost } = handlesFor(db);
  const work = vi.fn(async () => {});
  const job = new CloudSweep(
    kernel,
    txHost,
    { run: work } as unknown as CloudRecovery,
    undefined as never,
    undefined as never,
  );
  const read = async () =>
    (await sql`SELECT digest FROM capybara.device_cleanup_digests ORDER BY digest`.execute(db))
      .rows;
  const before = await read();
  const record = vi.fn();
  const meter = vi.spyOn(kernelMeter(), "createGauge").mockReturnValue({ record });
  try {
    await Reflect.getMetadata(LOCKED_JOB_BODY, job.sweep).body.call(job);
    expect(meter).toHaveBeenCalledWith("capybara.device.cleanup_registry", { unit: "By" });
    expect(record.mock.calls).toEqual([[expect.any(Number)]]);
    const [sample] = (
      await sql<{
        total: string;
        indexes: string;
      }>`SELECT pg_table_size('capybara.device_cleanup_digests') + pg_indexes_size('capybara.device_cleanup_digests') AS total, pg_indexes_size('capybara.device_cleanup_digests') AS indexes`.execute(
        db,
      )
    ).rows;
    expect(Number(sample?.indexes)).toBeGreaterThan(0);
    expect(record.mock.calls[0]?.[0]).toBe(Number(sample?.total));
    expect(await read()).toEqual(before);
  } finally {
    meter.mockRestore();
  }
});

it("holds a durable lookup claim across a stale concurrent delivery", async () => {
  const f = await fixture(false);
  const lookup = await f.step();
  await expect(f.step()).rejects.toThrow("Unverified terminal cloud erasure");
  await withOrgScope(f.org, () => lookup?.());
  await f.step();
  const rows =
    await sql`SELECT allocation_id FROM capybara.device_cleanup_lookups WHERE allocation_id=${f.id}`.execute(
      db,
    );
  expect(rows.rows).toEqual([{ allocation_id: f.id }]);
});

it("records one staging round count per job including failed attempts without labels", async () => {
  const { OrgErasure } = await import("../../src/erasure/org-worker.js");
  const { kernelMeter } = await import("../../src/infra/metrics/kernel-metrics.js");
  const record = vi.fn();
  const meter = vi.spyOn(kernelMeter(), "createHistogram").mockReturnValue({ record });
  try {
    const cloud = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("lost"));
    const worker = {
      prepareUsage: vi.fn(),
      runStage: vi
        .fn()
        .mockResolvedValueOnce({ cloud })
        .mockResolvedValueOnce({ cloud })
        .mockResolvedValueOnce(undefined),
    };
    const run = () =>
      OrgErasure.prototype.run.call(
        worker as unknown as InstanceType<typeof OrgErasure>,
        "request",
        1,
        "org",
      );
    await expect(run()).rejects.toThrow("lost");
    await run();
    expect(meter).toHaveBeenCalledWith("capybara.device.erasure_staging_rounds", { unit: "1" });
    expect(record.mock.calls).toEqual([[2], [0]]);
  } finally {
    meter.mockRestore();
  }
});
