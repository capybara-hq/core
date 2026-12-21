import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import {
  prepareRlsTestDb,
  registerTestExtensionNames,
  startTestPostgres,
  testExtensionDbUrl,
} from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { KernelConfigSchema } from "../../src/config/schema.js";
import { kernelDb } from "../../src/db/kernel-schema.js";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import { AccountDeviceCleanup } from "../../src/erasure/device-cleanup.js";
import { eraseOrgBatch } from "../../src/erasure/org-batches.js";
import { orgCatalogDrift } from "../../src/erasure/org-catalog.js";
import { ErasureSweep } from "../../src/erasure/sweep.job.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import * as kernelMetrics from "../../src/infra/metrics/kernel-metrics.js";
import { LOCKED_JOB_BODY, type LockedJobBody } from "../../src/infra/schedule/locked-tick.js";
import { KERNEL_MIGRATIONS_DIR } from "../../src/kernel.js";
import { configOf, handlesFor } from "../helpers/identity.js";
import { migrateThrough } from "./migrate-through.js";

let runtime: ReturnType<typeof createDb>;
let pg: Awaited<ReturnType<typeof startTestPostgres>>, db: ReturnType<typeof createDb>;
beforeAll(async () => {
  pg = await startTestPostgres();
  await migrateThrough(pg.url, "0281");
  await migrate(pg.url, { schema: "capybara", dir: KERNEL_MIGRATIONS_DIR });
  db = createDb(pg.url, 3);
  await registerTestExtensionNames(["test-device-erasure"]);
  const config = await prepareRlsTestDb(
    KernelConfigSchema.shape.db.parse({ url: pg.url, rls: "enforce" }),
  );
  runtime = createDb(config.url, 3);
  await sql`INSERT INTO capybara.orgs(id,slug,name) VALUES ('one','one','One'),('two','two','Two')`.execute(
    db,
  );
});
afterAll(async () => {
  await runtime?.destroy();
  await db?.destroy();
  await pg?.stop();
});

it("isolates both org relations and preserves the reviewed erasure map", async () => {
  const rows = await sql`SELECT c.relname FROM pg_class c JOIN pg_policy p ON p.polrelid=c.oid
 WHERE c.relnamespace='capybara'::regnamespace AND c.relrowsecurity AND c.relforcerowsecurity
 AND p.polname='org_scope' AND p.polwithcheck IS NOT NULL AND c.relname IN ('device_create_intents','device_erasure_passes') ORDER BY 1`.execute(
    db,
  );
  expect(rows.rows).toEqual([
    { relname: "device_create_intents" },
    { relname: "device_erasure_passes" },
  ]);
  expect(await orgCatalogDrift(kernelDb(db))).toBeUndefined();
});

it("limits candidate reads to the approved fields: one key, the reason and the engine identity", async () => {
  const fields = await sql<{
    column_name: string;
  }>`SELECT column_name FROM information_schema.columns WHERE table_schema='capybara' AND table_name='device_orphan_candidates' ORDER BY ordinal_position`.execute(
    db,
  );
  expect(fields.rows.map((x) => x.column_name)).toEqual([
    "orphan_id",
    "allocation_id",
    "cleanup_resource_id",
    "reason",
    "provider",
    "deployment_id",
    "engine_id",
    "instance_generation",
    "resource_role",
    "created_at",
    "abandoned_at",
  ]);
});

const engine = randomUUID(),
  deployment = randomUUID();
const check = { code: "23514" };
const fk = { code: "23503" };
const digest = (n: number) => Buffer.alloc(32, n);
const master = randomUUID();

async function route(origin: "org" | "keyless" | "platform") {
  const version = randomUUID();
  await sql`INSERT INTO capybara.device_cleanup_routes VALUES
 (${version},'device-docker',${engine},${deployment},${digest(1)},${origin})`.execute(db);
  return version;
}

async function reserve(org: string, device: string, version: string | null = null) {
  const id = randomUUID();
  await sql`INSERT INTO capybara.device_provider_allocations
 (org_id,allocation_id,device_id,provider,deployment_id,engine_id,profile_digest,resource_role,instance_generation,fence,credential_origin,cleanup_credential_ref)
 VALUES (${org},${id},${device},'device-docker',${deployment},${engine},repeat('a',64),'instance',gen_random_uuid(),9,${version ? "org" : "keyless"},${version})`.execute(
    db,
  );
  return id;
}

function intent(id: string, routeId: string, orgKey: string | null = null, expired = false) {
  return sql`INSERT INTO capybara.device_create_intents
 (org_id,allocation_id,source_id,provider,deployment_id,engine_id,instance_generation,resource_role,created_at,fence,
 route_version,credential_origin,org_key_owner,org_version,org_ciphertext,request_digest,dispatch_lease,dispatch_until)
 SELECT org_id,allocation_id,allocation_id,provider,deployment_id::uuid,engine_id::uuid,instance_generation,resource_role,created_at,
 fence,${routeId},${orgKey ? "org" : "keyless"},${orgKey},cleanup_credential_ref,${orgKey ? digest(2) : null},${digest(3)},gen_random_uuid(),
 now()+${expired ? -1 : 1}*interval '1 hour'
 FROM capybara.device_provider_allocations WHERE allocation_id=${id}`.execute(db);
}

it("serializes dispatch, refuses a late claim and never reopens after a lost send", async () => {
  const routeId = await route("keyless"),
    id = await reserve("one", "race");
  await intent(id, routeId);
  const send = (target: string) =>
    sql`UPDATE capybara.device_create_intents SET dispatched_at=clock_timestamp()
 WHERE allocation_id=${target} AND dispatched_at IS NULL RETURNING dispatch_lease`.execute(db);
  const claims = await Promise.all([send(id), send(id)]);
  expect(claims.map((c) => c.rows.length).sort()).toEqual([0, 1]);
  await sql`UPDATE capybara.device_create_intents SET claim_generation=1 WHERE allocation_id=${id}`.execute(
    db,
  );
  expect((await send(id)).rows).toEqual([]);
  for (const assignment of [
    sql`dispatched_at=NULL`,
    sql`dispatch_lease=gen_random_uuid()`,
    sql`source_id=NULL`,
    sql`fence=10`,
    sql`route_version=gen_random_uuid()`,
  ]) {
    await expect(
      sql`UPDATE capybara.device_create_intents SET ${assignment} WHERE allocation_id=${id}`.execute(
        db,
      ),
    ).rejects.toMatchObject(check);
  }
  const late = await reserve("one", "late");
  await intent(late, routeId, null, true);
  await expect(send(late)).rejects.toMatchObject(check);
  await expect(
    sql`DELETE FROM capybara.device_create_intents WHERE allocation_id=${id}`.execute(db),
  ).rejects.toMatchObject(check);
});

it("binds org credentials to the source and keeps the DEK until disposition", async () => {
  const routeId = await route("org"),
    version = randomUUID();
  await sql`INSERT INTO capybara.org_data_keys(org_id,wrapped_key,master_key_id)
 VALUES ('one',${digest(1)},'v1'),('two',${digest(2)},'v2')`.execute(db);
  const id = await reserve("one", "retain", version);
  await expect(intent(id, routeId, "two")).rejects.toMatchObject(check);
  await expect(intent(id, await route("platform"), "one")).rejects.toMatchObject(fk);
  await intent(id, routeId, "one");
  await expect(
    sql`UPDATE capybara.device_create_intents SET phase='abandoned_unresolved' WHERE allocation_id=${id}`.execute(
      db,
    ),
  ).rejects.toMatchObject(check);
  await expect(
    sql`UPDATE capybara.device_create_intents SET org_version=gen_random_uuid() WHERE allocation_id=${id}`.execute(
      db,
    ),
  ).rejects.toMatchObject(check);
  await expect(
    sql`DELETE FROM capybara.org_data_keys WHERE org_id='one'`.execute(db),
  ).rejects.toMatchObject(fk);
});

it.each(["pending", "no_effect"])(
  "keeps only account-free work after account removal for %s",
  async (phase) => {
    const owner = randomUUID(),
      device = randomUUID(),
      org = "one";
    await sql`INSERT INTO capybara.accounts(id,display_name,status,erasure_requested) VALUES (${owner},'Owner','disabled',true)`.execute(
      db,
    );
    await sql`INSERT INTO capybara.devices(id,org_id,owner_kind,owner_account_id,deleted_at,files_destroyed_at)
 VALUES (${device},${org},'personal',${owner},now(),now())`.execute(db);
    const id = await reserve(org, device);
    const workspace = randomUUID();
    await sql`INSERT INTO capybara.device_provider_allocations
 (org_id,allocation_id,device_id,provider,deployment_id,engine_id,profile_digest,resource_role,instance_generation,fence,credential_origin,docker_disk_mb,state)
 VALUES (${org},${workspace},${device},'device-docker',${deployment},${engine},repeat('a',64),'workspace',gen_random_uuid(),9,'keyless',2048,'retired')`.execute(
      db,
    );
    await intent(id, await route("keyless"));
    const h = handlesFor(db);
    const cleanup = new AccountDeviceCleanup(h.db, h.txHost, {
      retireForErasure: async () => {},
      oweErasureVerification: async () => undefined,
      eraseHistoricalMachine: async () => false,
      revokeOrgMachine: async () => false,
    });
    const batch = () => withOrgScope(org, () => h.txHost.run(() => cleanup.batch(org, owner)));
    expect(await batch()).toMatchObject({ blocked: "device-destruction-unverified" });
    await sql`UPDATE capybara.device_provider_allocations SET state='retired' WHERE allocation_id=${id}`.execute(
      db,
    );
    if (phase === "pending") {
      // A first pass may still be invisible while it owns the allocation lock.
      await db.transaction().execute(async (tx) => {
        await sql`SELECT FROM capybara.device_provider_allocations WHERE allocation_id=${id} FOR UPDATE`.execute(
          tx,
        );
        await withOrgScope(org, () =>
          h.txHost.run(async () => {
            await sql`SET LOCAL lock_timeout='1s'`.execute(h.db.db);
            expect(await cleanup.batch(org, owner)).toMatchObject({
              blocked: "device-destruction-unverified",
            });
          }),
        );
      });
      const rollback = new Error("rollback terminal pass");
      await expect(
        withOrgScope(org, () =>
          h.txHost.run(async () => {
            await sql`UPDATE capybara.orgs SET deleted_at=now() WHERE id=${org}`.execute(h.db.db);
            await sql`INSERT INTO capybara.device_erasure_passes(org_id) VALUES (${org})`.execute(
              h.db.db,
            );
            expect(await cleanup.batch(org, owner)).toMatchObject({
              blocked: "device-destruction-unverified",
            });
            expect(
              (
                await sql`SELECT source_id FROM capybara.device_create_intents WHERE allocation_id=${id}`.execute(
                  h.db.db,
                )
              ).rows,
            ).toEqual([{ source_id: id }]);
            throw rollback;
          }),
        ),
      ).rejects.toBe(rollback);
    }
    if (phase === "no_effect")
      await sql`UPDATE capybara.device_create_intents SET phase='no_effect' WHERE allocation_id=${id}`.execute(
        db,
      );
    for (let n = 0; n < 4; n++) if ((await batch()).done) break;
    expect((await sql`SELECT FROM capybara.devices WHERE id=${device}`.execute(db)).rows).toEqual(
      [],
    );
    expect(
      (
        await sql`SELECT docker_disk_mb FROM capybara.device_provider_allocations WHERE allocation_id IN (${id},${workspace})`.execute(
          db,
        )
      ).rows,
    ).toEqual([]);
    expect(
      (
        await sql`SELECT org_id,source_id FROM capybara.device_create_intents WHERE allocation_id=${id}`.execute(
          db,
        )
      ).rows,
    ).toEqual(phase === "pending" ? [{ org_id: org, source_id: null }] : []);
  },
);

it("allows one pass per irreversible tombstone and blocks erasure before disposition", async () => {
  const start = () =>
    sql`INSERT INTO capybara.device_erasure_passes(org_id) VALUES ('two') ON CONFLICT DO NOTHING RETURNING deadline_at`.execute(
      db,
    );
  await expect(start()).rejects.toMatchObject(check);
  await sql`UPDATE capybara.orgs SET deleted_at=now() WHERE id='two'`.execute(db);
  const [a, b] = await Promise.all([start(), start()]);
  expect(a.rows.length + b.rows.length).toEqual(1);
  const original = [...a.rows, ...b.rows][0];
  const advance =
    await sql`UPDATE capybara.device_erasure_passes SET owner_generation=1,phase='staging'
 WHERE org_id='two' AND deadline_at=started_at+interval '30 seconds' RETURNING deadline_at`.execute(
      db,
    );
  expect(advance.rows).toEqual([original]);
  await expect(
    sql`UPDATE capybara.device_erasure_passes SET deadline_at=now() WHERE org_id='two'`.execute(db),
  ).rejects.toMatchObject(check);
  const batch = () =>
    withOrgScope("two", () =>
      kernelDb(db)
        .transaction()
        .execute((tx) => eraseOrgBatch(tx, "two", "rows")),
    );
  expect(await batch()).toMatchObject({ blocked: "device_erasure_passes" });
  await sql`UPDATE capybara.device_erasure_passes SET phase='complete' WHERE org_id='two'`.execute(
    db,
  );
  await expect(
    sql`DELETE FROM capybara.device_erasure_passes WHERE org_id='two'`.execute(db),
  ).rejects.toMatchObject(check);
  const id = await reserve("two", "org-device");
  await intent(id, await route("keyless"));
  expect(await batch()).toMatchObject({ blocked: "device_create_intents" });
  await sql`UPDATE capybara.device_provider_allocations SET state='retired' WHERE allocation_id=${id}`.execute(
    db,
  );
  await sql`UPDATE capybara.device_create_intents SET phase='no_effect' WHERE allocation_id=${id}`.execute(
    db,
  );
  expect(await batch()).toEqual({ removed: 1 });
  expect(await batch()).toEqual({ removed: 1 });
});

it("drops a completed pass only with the org", async () => {
  await sql`INSERT INTO capybara.orgs(id,slug,name,deleted_at) VALUES ('gone','gone','Gone',now())`.execute(
    db,
  );
  await sql`INSERT INTO capybara.device_erasure_passes(org_id) VALUES ('gone')`.execute(db);
  await expect(sql`DELETE FROM capybara.orgs WHERE id='gone'`.execute(db)).rejects.toMatchObject(
    check,
  );
  await sql`UPDATE capybara.device_erasure_passes SET phase='complete' WHERE org_id='gone'`.execute(
    db,
  );
  await sql`DELETE FROM capybara.orgs WHERE id='gone'`.execute(db);
  expect(
    (await sql`SELECT FROM capybara.device_erasure_passes WHERE org_id='gone'`.execute(db)).rows,
  ).toEqual([]);
});

it("rejects a split extension login and scopes device storage on the runtime login", async () => {
  const ext = createDb(await testExtensionDbUrl(pg.url, "test-device-erasure"), 1);
  try {
    for (const t of [
      "device_create_intents",
      "device_erasure_passes",
      "device_cleanup_routes",
      "device_cleanup_credentials",
      "device_cleanup_digests",
      "device_cleanup_digest_keys",
      "device_cleanup_lookups",
      "device_cleanup_resources",
      "device_cleanup_recovery",
      "device_orphan_records",
      "device_orphan_tickets",
      "device_orphan_expiry",
      "device_orphan_candidates",
    ]) {
      await expect(sql`SELECT FROM ${sql.id("capybara", t)}`.execute(ext)).rejects.toMatchObject({
        code: "42501",
      });
    }
  } finally {
    await ext.destroy();
  }
  const id = await reserve("one", "isolation"),
    r = await route("keyless");
  await intent(id, r);
  for (const [mode, scope] of [
    ["enforce", "org"],
    ["enforce", ""],
    ["off", "org"],
    ["enforce", "platform"],
  ] as const) {
    await runtime.transaction().execute(async (tx) => {
      await sql`SELECT set_config('capybara.rls',${mode},true),set_config('capybara.scope',${scope},true),set_config('capybara.org_id',${scope === "org" ? "two" : ""},true)`.execute(
        tx,
      );
      expect(
        (await sql`SELECT FROM capybara.device_cleanup_routes WHERE route_version=${r}`.execute(tx))
          .rows.length,
      ).toBe(scope === "platform" ? 1 : 0);
      if (mode === "enforce") {
        expect(
          (
            await sql`UPDATE capybara.device_create_intents SET claim_generation=claim_generation+1 WHERE allocation_id=${id} RETURNING org_id`.execute(
              tx,
            )
          ).rows,
        ).toEqual(scope === "platform" ? [{ org_id: "one" }] : []);
      }
    });
  }
});

it("keeps lookup-only work pinned through rotation and burns its digest even after retirement", async () => {
  const r = await route("platform"),
    v = randomUUID(),
    other = randomUUID(),
    key = randomUUID();
  await sql`INSERT INTO capybara.device_cleanup_digest_keys VALUES (${key},'m1',${digest(1)})`.execute(
    db,
  );
  await sql`INSERT INTO capybara.device_cleanup_credentials(version_id,route_version,master_key_id,ciphertext)
 VALUES (${v},${r},'m1',${digest(2)}),(${other},${r},'m1',${digest(3)})`.execute(db);
  const insert = () =>
    sql`INSERT INTO capybara.device_cleanup_lookups(key_version,digest,allocation_id,provider,
 deployment_id,engine_id,instance_generation,resource_role,created_at,route_version,credential_origin,platform_version,fence)
 VALUES (${key},${digest(4)},gen_random_uuid(),'device-docker',${deployment},${engine},gen_random_uuid(),'instance',now(),${r},'platform',${v},1)`.execute(
      db,
    );
  await insert();
  for (const assignment of [
    sql`platform_version=${other}`,
    sql`phase='stop'`,
    sql`staged_at=now()`,
    sql`failures=21`,
    sql`claim_until=staged_at+interval '169 hours'`,
  ]) {
    await expect(
      sql`UPDATE capybara.device_cleanup_lookups SET ${assignment} WHERE key_version=${key}`.execute(
        db,
      ),
    ).rejects.toMatchObject(check);
  }
  await expect(
    sql`DELETE FROM capybara.device_cleanup_credentials WHERE version_id=${v}`.execute(db),
  ).rejects.toMatchObject(fk);
  await expect(
    sql`UPDATE capybara.device_cleanup_routes SET endpoint_digest=${digest(9)} WHERE route_version=${r}`.execute(
      db,
    ),
  ).rejects.toMatchObject(check);
  for (const [table, version] of [
    ["device_cleanup_credentials", v],
    ["device_cleanup_digest_keys", key],
  ] as const) {
    await sql`UPDATE ${sql.id("capybara", table)} SET master_key_id='m2',ciphertext=${digest(6)} WHERE version_id=${version}`.execute(
      db,
    );
  }
  await sql`UPDATE capybara.device_cleanup_lookups SET failures=20 WHERE key_version=${key}`.execute(
    db,
  );
  await expect(
    sql`UPDATE capybara.device_cleanup_lookups SET claim_generation=1 WHERE key_version=${key}`.execute(
      db,
    ),
  ).rejects.toMatchObject(check);
  await sql`DELETE FROM capybara.device_cleanup_lookups WHERE key_version=${key}`.execute(db);
  await expect(insert()).rejects.toMatchObject({ code: "23505" });
  await expect(
    sql`DELETE FROM capybara.device_cleanup_digests WHERE key_version=${key}`.execute(db),
  ).rejects.toMatchObject(check);
  await expect(
    sql`DELETE FROM capybara.device_cleanup_digest_keys WHERE version_id=${key}`.execute(db),
  ).rejects.toMatchObject(fk);
});

it("separates verified-stop state from the immutable resource and preserves the absolute cap", async () => {
  const r = await route("org");
  await sql`INSERT INTO capybara.device_cleanup_digest_keys VALUES (${master},'m1',${digest(1)})`.execute(
    db,
  );
  const insert = () =>
    sql`INSERT INTO capybara.device_cleanup_resources VALUES
 (${master},${digest(4)},'device-docker',${engine},${deployment},'immutable')`.execute(db);
  await insert();
  const stage = (
    hours: number,
  ) => sql`INSERT INTO capybara.device_cleanup_recovery(key_version,digest,route_version,credential_origin,master_key_id,ciphertext,fence,staged_at,retry_at)
 VALUES (${master},${digest(4)},${r},'org','m1',${digest(7)},1,now()-${hours}*interval '1 hour',now()-interval '1 hour')`;
  await expect(
    db.transaction().execute(async (tx) => {
      await stage(168).execute(tx);
      await sql`UPDATE capybara.device_cleanup_recovery SET claim_generation=1 WHERE key_version=${master}`.execute(
        tx,
      );
    }),
  ).rejects.toMatchObject(check);
  await stage(1).execute(db);
  await expect(
    sql`UPDATE capybara.device_cleanup_resources SET engine_resource_id='other' WHERE key_version=${master}`.execute(
      db,
    ),
  ).rejects.toMatchObject(check);
  await expect(
    sql`UPDATE capybara.device_cleanup_recovery SET phase='deleting' WHERE key_version=${master}`.execute(
      db,
    ),
  ).rejects.toMatchObject(check);
  await sql`UPDATE capybara.device_cleanup_recovery SET phase='stopped_verified',claim_generation=1 WHERE key_version=${master}`.execute(
    db,
  );
  await sql`UPDATE capybara.device_cleanup_recovery SET phase='deleting',master_key_id='m2',ciphertext=${digest(8)} WHERE key_version=${master}`.execute(
    db,
  );
  await expect(
    sql`DELETE FROM capybara.device_cleanup_recovery WHERE key_version=${master}`.execute(db),
  ).rejects.toMatchObject(check);
  await sql`DELETE FROM capybara.device_cleanup_resources WHERE key_version=${master}`.execute(db);
  expect(
    (
      await sql`SELECT FROM capybara.device_cleanup_recovery WHERE key_version=${master}`.execute(
        db,
      )
    ).rows,
  ).toEqual([]);
  await expect(insert()).rejects.toMatchObject({ code: "23505" });
});

it("hides expired candidates before the bounded locked sweep, even with erasure disabled", async () => {
  const live = randomUUID();
  await sql`INSERT INTO capybara.device_orphan_expiry VALUES (${live},now()-interval '719 hours')`.execute(
    db,
  );
  await sql`INSERT INTO capybara.device_orphan_expiry SELECT gen_random_uuid(),clock_timestamp()-interval '721 hours' FROM generate_series(1,34)`.execute(
    db,
  );
  await sql`INSERT INTO capybara.device_orphan_expiry(orphan_id) VALUES (${live}) ON CONFLICT DO NOTHING`.execute(
    db,
  );
  expect(
    (
      await sql`SELECT column_name FROM information_schema.columns WHERE table_schema='capybara' AND table_name='device_orphan_tickets' ORDER BY ordinal_position`.execute(
        db,
      )
    ).rows,
  ).toEqual([{ column_name: "ticket" }, { column_name: "bucket" }]);
  expect(
    (
      await sql`SELECT FROM capybara.device_orphan_tickets t JOIN capybara.device_orphan_expiry e USING(ticket)
 WHERE t.ticket = e.orphan_id OR t.bucket < e.abandoned_at + interval '720 hours'
 OR t.bucket >= e.abandoned_at + interval '721 hours' OR t.bucket <> date_trunc('hour', t.bucket, 'UTC')`.execute(
        db,
      )
    ).rows,
  ).toEqual([]);
  await expect(
    sql`DELETE FROM capybara.device_orphan_tickets WHERE ticket=(SELECT ticket FROM capybara.device_orphan_expiry WHERE orphan_id=${live})`.execute(
      db,
    ),
  ).rejects.toMatchObject(check);
  const record = (provider: string, role: string) =>
    sql`INSERT INTO capybara.device_orphan_records
 (orphan_id,allocation_id,reason,provider,deployment_id,engine_id,instance_generation,resource_role,created_at)
 SELECT orphan_id,orphan_id,'erasure_unresolved',${provider},${deployment},${engine},gen_random_uuid(),${role},now()-interval '1 year' FROM capybara.device_orphan_expiry`.execute(
      db,
    );
  await expect(record("arbitrary", "instance")).rejects.toMatchObject(check);
  await expect(record("device-docker", "arbitrary")).rejects.toMatchObject(check);
  await record("device-docker", "workspace");
  await expect(
    sql`DELETE FROM capybara.device_orphan_expiry WHERE orphan_id=${live}`.execute(db),
  ).rejects.toMatchObject(check);
  await expect(
    db.transaction().execute(async (tx) => {
      await sql`DELETE FROM capybara.device_orphan_expiry WHERE orphan_id<>${live}`.execute(tx);
      throw new Error("rollback");
    }),
  ).rejects.toThrow("rollback");
  await expect(
    sql`UPDATE capybara.device_orphan_expiry SET abandoned_at=now() WHERE orphan_id=${live}`.execute(
      db,
    ),
  ).rejects.toMatchObject(check);
  await expect(
    sql`UPDATE capybara.device_orphan_records SET engine_id=gen_random_uuid() WHERE orphan_id=${live}`.execute(
      db,
    ),
  ).rejects.toMatchObject(check);
  await runtime.transaction().execute(async (tx) => {
    await sql`SET LOCAL TIME ZONE 'America/New_York'`.execute(tx);
    await sql`SELECT set_config('capybara.rls','enforce',true)`.execute(tx);
    for (const scope of ["", "org", "platform"]) {
      await sql`SELECT set_config('capybara.scope',${scope},true)`.execute(tx);
      expect(
        (await sql`SELECT ticket, bucket FROM capybara.device_orphan_tickets`.execute(tx)).rows,
      ).toHaveLength(scope === "platform" ? 35 : 0);
      expect(
        (
          await sql`SELECT orphan_id, abandoned_at FROM capybara.device_orphan_expiry WHERE orphan_id <> ${live}`.execute(
            tx,
          )
        ).rows,
      ).toEqual([]);
      for (const table of [
        "device_orphan_candidates",
        "device_orphan_records",
        "device_orphan_expiry",
      ]) {
        expect(
          (await sql`SELECT orphan_id FROM ${sql.id("capybara", table)}`.execute(tx)).rows,
        ).toEqual(scope === "platform" ? [{ orphan_id: live }] : []);
      }
    }
  });
  expect(
    (await sql`SELECT allocation_id FROM capybara.device_orphan_candidates`.execute(db)).rows,
  ).toEqual([{ allocation_id: live }]);
  const h = handlesFor(runtime);
  const job = new ErasureSweep(
    h.db,
    configOf({ retention: { erasureEnabled: false, destructiveEnabled: false } }) as never,
    h.txHost,
    undefined as never,
    undefined as never,
    undefined as never,
  );
  const tick = Reflect.getMetadata(LOCKED_JOB_BODY, job.run) as LockedJobBody;
  expect(tick.name).toBe("data-erasure-sweep");
  for (const remaining of [3, 1, 1]) {
    await tick.body.call(job);
    for (const table of [
      "device_orphan_records",
      "device_orphan_expiry",
      "device_orphan_tickets",
    ]) {
      expect((await sql`SELECT FROM ${sql.id("capybara", table)}`.execute(db)).rows).toHaveLength(
        remaining,
      );
    }
  }
  expect(
    (await sql`SELECT allocation_id FROM capybara.device_orphan_candidates`.execute(db)).rows,
  ).toEqual([{ allocation_id: live }]);
});

it("counts candidate cleanup failures without interrupting erasure enrollment", async () => {
  const org = randomUUID();
  await sql`INSERT INTO capybara.orgs(id,slug,name,deleted_at) VALUES (${org},${org},'Test',now())`.execute(
    db,
  );
  const h = handlesFor(db);
  const enqueue = vi.fn();
  const warn = vi.fn();
  const job = new ErasureSweep(
    h.db,
    configOf({ retention: { erasureEnabled: true, destructiveEnabled: true } }) as never,
    h.txHost,
    { enqueue } as never,
    undefined as never,
    { warn } as never,
  );
  const tick = Reflect.getMetadata(LOCKED_JOB_BODY, job.run) as LockedJobBody;
  const count = vi.spyOn(kernelMetrics, "recordOrphanExpiryFailure");
  const failure = vi
    .spyOn(job as unknown as { expireCandidates(): Promise<bigint> }, "expireCandidates")
    .mockRejectedValue(new Error("secret"));
  try {
    await tick.body.call(job);
    expect(enqueue).toHaveBeenCalledWith("org", org);
    expect(count).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls).toEqual([["Device orphan expiry failed"]]);
  } finally {
    count.mockRestore();
    failure.mockRestore();
  }
});

it("enforces candidate_read age independently of expiry metadata and the public view", async () => {
  const login = (await sql<{ login: string }>`SELECT current_user AS login`.execute(runtime))
    .rows[0]?.login;
  if (!login) throw new Error("Missing runtime role");
  const rollback = new Error("rollback isolated policy fixture");
  await expect(
    db.transaction().execute(async (tx) => {
      const good = randomUUID(),
        expired = randomUUID();
      await sql`INSERT INTO capybara.device_orphan_expiry(orphan_id,abandoned_at) VALUES (${good},now()),(${expired},now()-interval '720 hours')`.execute(
        tx,
      );
      await sql`INSERT INTO capybara.device_orphan_records(orphan_id,allocation_id,reason,provider,deployment_id,engine_id,instance_generation,resource_role,created_at) SELECT orphan_id,orphan_id,'erasure_unresolved','device-e2b',gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),'instance',abandoned_at FROM capybara.device_orphan_expiry WHERE orphan_id IN (${good},${expired})`.execute(
        tx,
      );
      // Isolate the raw record policy. This transaction never commits the relaxed metadata policy.
      await sql`ALTER POLICY expiry_read ON capybara.device_orphan_expiry USING (capybara.device_cleanup_platform_scope())`.execute(
        tx,
      );
      await sql`SET LOCAL ROLE ${sql.id(login)}`.execute(tx);
      await sql`SELECT set_config('capybara.scope','platform',true),set_config('capybara.rls','enforce',true)`.execute(
        tx,
      );
      expect(
        (
          await sql`SELECT FROM capybara.device_orphan_expiry WHERE orphan_id IN (${good},${expired})`.execute(
            tx,
          )
        ).rows,
      ).toHaveLength(2);
      expect(
        (
          await sql`SELECT allocation_id FROM capybara.device_orphan_records WHERE allocation_id IN (${good},${expired})`.execute(
            tx,
          )
        ).rows,
      ).toEqual([{ allocation_id: good }]);
      throw rollback;
    }),
  ).rejects.toBe(rollback);
});

it("rejects unrelated default grants, inherited runtime membership and direct cleanup table grants", async () => {
  const login = (await sql<{ login: string }>`SELECT current_user AS login`.execute(runtime))
    .rows[0]?.login;
  if (!login) throw new Error("Missing runtime role");
  const { cloudRoleProblem } = await import("../../src/infra/database/rls-role.js");
  expect(await cloudRoleProblem(runtime)).toBeUndefined();
  const other = sql.id(`review_${randomUUID()}`);
  for (const grant of [
    sql`ALTER DEFAULT PRIVILEGES FOR ROLE capybara_owner IN SCHEMA capybara GRANT SELECT ON TABLES TO PUBLIC`,
    sql`GRANT SELECT ON capybara.device_cleanup_recovery TO ${other}`,
    sql`GRANT ${sql.id(login)} TO ${other}`,
  ]) {
    const done = new Error("rollback ACL");
    await expect(
      db.transaction().execute(async (tx) => {
        await sql`CREATE ROLE ${other}`.execute(tx);
        await grant.execute(tx);
        await sql`SET LOCAL ROLE ${sql.id(login)}`.execute(tx);
        expect(await cloudRoleProblem(tx)).toBeTruthy();
        throw done;
      }),
    ).rejects.toBe(done);
  }
});

it.each(["guard_device_create_intent", "guard_device_erasure_pass", "issue_device_orphan_ticket"])(
  "refuses an explicit grant on %s",
  async (name) => {
    const { cloudRoleProblem } = await import("../../src/infra/database/rls-role.js");
    const rollback = new Error("rollback routine grant");
    await expect(
      db.transaction().execute(async (tx) => {
        await sql`SET LOCAL ROLE capybara_runtime`.execute(tx);
        expect(await cloudRoleProblem(tx)).toBeUndefined();
        await sql`RESET ROLE`.execute(tx);
        await sql`GRANT EXECUTE ON FUNCTION capybara.${sql.id(name)}() TO PUBLIC`.execute(tx);
        await sql`SET LOCAL ROLE capybara_runtime`.execute(tx);
        expect(await cloudRoleProblem(tx)).toBeTruthy();
        throw rollback;
      }),
    ).rejects.toBe(rollback);
  },
);

it("recognizes implicit PUBLIC execution when a cleanup function has a null ACL", async () => {
  const { cloudRoleProblem } = await import("../../src/infra/database/rls-role.js");
  const rollback = new Error("rollback routine defaults");
  await expect(
    db.transaction().execute(async (tx) => {
      // Use a new overload created with the bootstrap role's PostgreSQL defaults.
      await sql`CREATE FUNCTION capybara.device_cleanup_platform_scope(integer) RETURNS boolean LANGUAGE sql AS 'SELECT false'`.execute(
        tx,
      );
      await sql`ALTER FUNCTION capybara.device_cleanup_platform_scope(integer) OWNER TO capybara_owner`.execute(
        tx,
      );
      expect(
        (
          await sql`SELECT proacl FROM pg_proc WHERE oid='capybara.device_cleanup_platform_scope(integer)'::regprocedure`.execute(
            tx,
          )
        ).rows,
      ).toEqual([{ proacl: null }]);
      await sql`SET LOCAL ROLE capybara_runtime`.execute(tx);
      expect(await cloudRoleProblem(tx)).toBeTruthy();
      throw rollback;
    }),
  ).rejects.toBe(rollback);
});

it("preserves owner and runtime execution on all seven split routines across repeated revocation", async () => {
  const migration = await readFile(
    new URL("../../src/migrations/0283_device_erasure_routine_privileges.sql", import.meta.url),
    "utf8",
  );
  const { cloudRoleProblem } = await import("../../src/infra/database/rls-role.js");
  await db.transaction().execute(async (tx) => {
    await sql`SET LOCAL ROLE capybara_owner`.execute(tx);
    const check = async () => {
      const { rows } = await sql`SELECT
        has_function_privilege(p.proowner,p.oid,'EXECUTE') AS owner_ok,
        has_function_privilege('capybara_runtime',p.oid,'EXECUTE') AS runtime_ok,
        has_function_privilege('public',p.oid,'EXECUTE') AS public_ok
        FROM pg_proc p WHERE p.pronamespace='capybara'::regnamespace AND p.pronargs=0
        AND p.proname IN ('guard_device_create_intent','guard_device_erasure_pass',
          'register_device_cleanup_digest','guard_device_cleanup_work','issue_device_orphan_ticket',
          'device_cleanup_platform_scope','guard_device_cleanup_identity')`.execute(tx);
      expect(rows).toEqual(Array(7).fill({ owner_ok: true, runtime_ok: true, public_ok: false }));
    };
    await check();
    await sql.raw(migration).execute(tx);
    await sql.raw(migration).execute(tx);
    await check();
    await sql`SET LOCAL ROLE capybara_runtime`.execute(tx);
    expect(await cloudRoleProblem(tx)).toBeUndefined();
  });
});

it.each(["account", "org"])(
  "keeps every Docker service launch immutable until terminal %s erasure",
  async (scope) => {
    const owner = randomUUID(),
      device = randomUUID(),
      binding = randomUUID();
    await sql`INSERT INTO capybara.accounts(id,display_name,status) VALUES (${owner},'Owner','active')`.execute(
      db,
    );
    await sql`INSERT INTO capybara.devices(id,org_id,owner_kind,owner_account_id,provider)
    VALUES (${device},'one','personal',${owner},'device-docker')`.execute(db);
    const allocation = await reserve("one", device);
    await sql`UPDATE capybara.device_provider_allocations SET state='bound', engine_resource_id=repeat('a',64)
    WHERE allocation_id=${allocation}`.execute(db);
    await sql`UPDATE capybara.device_provider_allocations SET docker_incarnation=gen_random_uuid()::text WHERE allocation_id=${allocation}`.execute(
      db,
    );
    await sql`INSERT INTO capybara.device_work_bindings
    (id,org_id,device_id,account_id,instance_id,service,placement_id,tree_id,required_scope,status,docker_allocation_id)
    VALUES (${binding},'one',${device},${owner},repeat('a',64),'demo.a','placement','tree','{}','running',${allocation})`.execute(
      db,
    );
    const append = (tag: string) =>
      sql`INSERT INTO capybara.device_docker_service_tags
    (org_id,device_id,binding_id,tag) VALUES ('one',${device},${binding},${tag})`.execute(db);
    await append("01900000-0000-7000-8000-000000000001");
    await append("01900000-0000-7000-8000-000000000002");
    const remove = () =>
      sql`DELETE FROM capybara.device_docker_service_tags WHERE binding_id=${binding}`.execute(db);
    await expect(
      sql`UPDATE capybara.device_docker_service_tags SET tag=tag WHERE binding_id=${binding}`.execute(
        db,
      ),
    ).rejects.toMatchObject({ code: "23514" });
    await expect(remove()).rejects.toMatchObject({ code: "23514" });
    await sql`UPDATE capybara.device_work_bindings SET status='stopping' WHERE id=${binding}`.execute(
      db,
    );
    await expect(append("01900000-0000-7000-8000-000000000003")).rejects.toMatchObject({
      code: "23514",
    });
    if (scope === "org") {
      await sql`UPDATE capybara.orgs SET deleted_at=now() WHERE id='one'`.execute(db);
      await sql`INSERT INTO capybara.device_erasure_passes(org_id) VALUES ('one')`.execute(db);
      await expect(remove()).rejects.toMatchObject({ code: "23514" });
      await sql`UPDATE capybara.device_erasure_passes SET phase='complete' WHERE org_id='one'`.execute(
        db,
      );
      expect((await remove()).numAffectedRows).toBe(2n);
      return;
    }
    await sql`UPDATE capybara.accounts SET status='disabled', erasure_requested=true WHERE id=${owner}`.execute(
      db,
    );
    await expect(remove()).rejects.toMatchObject({ code: "23514" });
    await sql`UPDATE capybara.devices SET deleted_at=now(), files_destroyed_at=now() WHERE id=${device}`.execute(
      db,
    );
    expect((await remove()).numAffectedRows).toBe(2n);
  },
);
