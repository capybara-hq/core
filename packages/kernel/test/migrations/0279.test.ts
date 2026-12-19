import { randomUUID } from "node:crypto";
import { startTestPostgres } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, expect, it } from "vitest";
import { kernelDb } from "../../src/db/kernel-schema.js";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import { AccountDeviceCleanup } from "../../src/erasure/device-cleanup.js";
import { eraseOrgBatch } from "../../src/erasure/org-batches.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { KERNEL_MIGRATIONS_DIR } from "../../src/kernel.js";
import { seedCloudVersion } from "../helpers/cloud-credentials.js";
import { handlesFor } from "../helpers/identity.js";

const tables = ["device_provider_allocations", "device_provider_stop_evidence"];
let pg: Awaited<ReturnType<typeof startTestPostgres>>, db: ReturnType<typeof createDb>;
beforeAll(async () => {
  pg = await startTestPostgres();
  await migrate(pg.url, { schema: "capybara", dir: KERNEL_MIGRATIONS_DIR });
  db = createDb(pg.url, 2);
  await sql`INSERT INTO capybara.orgs(id,slug,name) VALUES ('one','one','One'),('two','two','Two')`.execute(
    db,
  );
});
afterAll(async () => {
  await db?.destroy();
  await pg?.stop();
});

it("installs both forced policies with no inferred allocation or backfilled receipt", async () => {
  const rows = await sql`SELECT c.relname FROM pg_class c JOIN pg_policy p ON p.polrelid=c.oid
 WHERE c.relnamespace='capybara'::regnamespace AND c.relrowsecurity AND c.relforcerowsecurity
 AND p.polname='org_scope' AND c.relname IN (${sql.join(tables)}) ORDER BY 1`.execute(db);
  expect(rows.rows).toEqual(tables.map((relname) => ({ relname })));
  for (const table of tables)
    expect((await sql`SELECT FROM ${sql.id("capybara", table)}`.execute(db)).rows).toEqual([]);
});

function allocate(id: string, org: string, device: string, credential: string | null) {
  return sql`INSERT INTO capybara.device_provider_allocations
 (org_id,allocation_id,device_id,provider,deployment_id,engine_id,profile_digest,resource_role,instance_generation,fence,credential_origin,cleanup_credential_ref)
 VALUES (${org},${id},${device},'device-e2b','deployment','engine',repeat('a',64),'instance',gen_random_uuid(),9,'platform',${credential})`.execute(
    db,
  );
}
const pin = async () => (await seedCloudVersion(db)).version;

it("rejects allocation ID reuse after retirement, even across orgs, and missing credential references", async () => {
  const id = randomUUID();
  await allocate(id, "one", "d1", await pin());
  await sql`UPDATE capybara.device_provider_allocations SET state='retired' WHERE allocation_id=${id}`.execute(
    db,
  );
  await expect(allocate(id, "two", "other", await pin())).rejects.toMatchObject({ code: "23505" });
  await expect(allocate(randomUUID(), "one", "d2", null)).rejects.toMatchObject({ code: "23514" });
});

it("requires a same-device allocation or a complete enrollment and separates retirement from settlement", async () => {
  const id = randomUUID();
  await allocate(id, "one", "d3", await pin());
  const attach = (org: string, device: string, allocation: string | null) =>
    sql`INSERT INTO capybara.device_provider_stop_evidence
 (org_id,device_id,source_kind,source_id,target_kind,target_id,allocation_id)
 VALUES (${org},${device},'operation','op','tag','tag',${allocation})`.execute(db);
  await expect(attach("two", "d3", id)).rejects.toMatchObject({ code: "23503" });
  await expect(attach("one", "other", id)).rejects.toMatchObject({ code: "23503" });
  await expect(attach("one", "d3", null)).rejects.toMatchObject({ code: "23514" });
  await attach("one", "d3", id);
  await expect(attach("one", "d3", id)).rejects.toMatchObject({ code: "23505" });
  await expect(
    sql`UPDATE capybara.device_provider_stop_evidence SET settled_at=now(),retired_at=now() WHERE allocation_id=${id}`.execute(
      db,
    ),
  ).rejects.toMatchObject({ code: "23514" });
});

it("enforces org read and write isolation on both tables", async () => {
  await allocate(randomUUID(), "one", "d4", await pin());
  await sql`INSERT INTO capybara.device_provider_stop_evidence
 (org_id,device_id,source_kind,source_id,target_kind,target_id,machine_id,epoch)
 VALUES ('one','d4','binding','binding','tree','tree',gen_random_uuid(),'epoch')`.execute(db);
  for (const table of tables) {
    for (const org of ["one", "two"]) {
      await db.transaction().execute(async (tx) => {
        await sql`SET LOCAL ROLE pg_read_all_data`.execute(tx);
        await sql`SELECT set_config('capybara.rls','enforce',true),set_config('capybara.scope','org',true),set_config('capybara.org_id',${org},true)`.execute(
          tx,
        );
        expect(
          (
            await sql`SELECT org_id FROM ${sql.id("capybara", table)} WHERE device_id='d4'`.execute(
              tx,
            )
          ).rows,
        ).toEqual(org === "one" ? [{ org_id: org }] : []);
      });
    }
    await expect(
      db.transaction().execute(async (tx) => {
        await sql`SET LOCAL ROLE pg_write_all_data`.execute(tx);
        await sql`SELECT set_config('capybara.rls','enforce',true),set_config('capybara.scope','org',true),set_config('capybara.org_id','one',true)`.execute(
          tx,
        );
        if (table === "device_provider_allocations") {
          await sql`INSERT INTO capybara.device_provider_allocations
            (org_id,allocation_id,device_id,provider,deployment_id,engine_id,profile_digest,resource_role,instance_generation,fence,credential_origin,cleanup_credential_ref)
            VALUES ('two',gen_random_uuid(),'d','device-e2b','deployment','engine',repeat('b',64),'instance',gen_random_uuid(),10,'platform',gen_random_uuid())`.execute(
            tx,
          );
        } else {
          await sql`INSERT INTO capybara.device_provider_stop_evidence
            (org_id,device_id,source_kind,source_id,target_kind,target_id,machine_id,epoch)
            VALUES ('two','d','binding','source','tree','tree',gen_random_uuid(),'e')`.execute(tx);
        }
      }),
    ).rejects.toMatchObject({
      code: "42501",
      message: expect.stringContaining("row-level security"),
    });
  }
});

it.each(["account", "org"])(
  "erases the evidence index without a receipt during %s erasure",
  async (kind) => {
    const org = `erase-${kind}`,
      device = `device-${kind}`,
      owner = `owner-${kind}`;
    await sql`INSERT INTO capybara.orgs(id,slug,name,deleted_at) VALUES (${org},${org},${org},${kind === "org" ? new Date() : null})`.execute(
      db,
    );
    await sql`INSERT INTO capybara.accounts(id,display_name,status,erasure_requested) VALUES (${owner},'Owner','disabled',true)`.execute(
      db,
    );
    await sql`INSERT INTO capybara.devices(id,org_id,owner_kind,owner_account_id,deleted_at,files_destroyed_at)
 VALUES (${device},${org},'personal',${owner},now(),now())`.execute(db);
    const id = randomUUID();
    await allocate(id, org, device, await pin());
    await sql`INSERT INTO capybara.device_provider_stop_evidence(org_id,device_id,source_kind,source_id,target_kind,target_id,allocation_id)
 VALUES (${org},${device},'retirement','retirement','instance','sandbox',${id})`.execute(db);
    const h = handlesFor(db);
    const cleanup = new AccountDeviceCleanup(h.db, h.txHost, {
      retireForErasure: async () => {},
      oweErasureVerification: async () => undefined,
      eraseHistoricalMachine: async () => false,
      revokeOrgMachine: async () => false,
    });
    await withOrgScope(org, async () => {
      for (const table of [...tables].reverse()) {
        if (kind === "org")
          expect(
            await kernelDb(db)
              .transaction()
              .execute((tx) => eraseOrgBatch(tx, org, "rows")),
          ).toEqual({ removed: 1 });
        else expect(await h.txHost.run(() => cleanup.batch(org, owner))).toEqual({ done: false });
        expect(
          (await sql`SELECT FROM ${sql.id("capybara", table)} WHERE org_id=${org}`.execute(db))
            .rows,
        ).toEqual([]);
      }
    });
  },
);

it("prevents rewriting the first owed time or rebinding a verified resource", async () => {
  const id = randomUUID();
  await allocate(id, "one", "immutable", await pin());
  await sql`UPDATE capybara.device_provider_allocations SET state='bound',engine_resource_id='first' WHERE allocation_id=${id}`.execute(
    db,
  );
  await sql`INSERT INTO capybara.device_provider_stop_evidence
 (org_id,device_id,source_kind,source_id,target_kind,target_id,allocation_id)
 VALUES ('one','immutable','retirement','original','instance','first',${id})`.execute(db);
  await expect(
    sql`UPDATE capybara.device_provider_stop_evidence SET stop_owed_at=stop_owed_at + interval '1 hour' WHERE allocation_id=${id}`.execute(
      db,
    ),
  ).rejects.toMatchObject({ code: "23514" });
  await expect(
    sql`UPDATE capybara.device_provider_allocations SET engine_resource_id='second' WHERE allocation_id=${id}`.execute(
      db,
    ),
  ).rejects.toMatchObject({ code: "23514" });
});

it("reserves one durable identity across competing transactions and refuses changed retry inputs", async () => {
  const { reserveDeviceAllocation } = await import("../../src/sandbox/provider-allocation.js");
  const intent = {
    org_id: "one",
    device_id: "racing",
    provider: "device-e2b",
    deployment_id: "deployment",
    engine_id: "engine",
    profile_digest: "a".repeat(64),
    resource_role: "instance",
    instance_generation: randomUUID(),
    fence: 1,
    credential_origin: "platform" as const,
    cleanup_credential_ref: (await seedCloudVersion(db)).version,
    parent_fs_allocation_id: null,
  };
  const other = (await seedCloudVersion(db)).version;
  const h = handlesFor(db);
  await withOrgScope("one", async () => {
    await expect(reserveDeviceAllocation(h.db, intent)).rejects.toThrow(
      "Device allocation requires its org transaction",
    );
  });
  const reserve = (input = intent) =>
    withOrgScope(input.org_id, () => h.txHost.run(() => reserveDeviceAllocation(h.db, input)));
  const results = await Promise.all([reserve(), reserve()]);
  expect(results.map((x) => x.created).sort()).toEqual([false, true]);
  const first = results[0].row.allocation_id;
  expect(first).toMatch(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
  expect(results[1].row.allocation_id).toBe(first);
  await sql`UPDATE capybara.device_provider_allocations SET engine_resource_id='sandbox-id',state='bound' WHERE allocation_id=${first}`.execute(
    db,
  );
  expect(await reserve()).toMatchObject({
    created: false,
    row: { allocation_id: first, engine_resource_id: "sandbox-id" },
  });
  for (const change of [
    { engine_id: "other" },
    { deployment_id: "other" },
    { cleanup_credential_ref: other },
    { profile_digest: "b".repeat(64) },
    { fence: 2 },
  ])
    await expect(reserve({ ...intent, ...change })).rejects.toThrow("Device allocation mismatch");
  await sql`UPDATE capybara.device_provider_allocations SET state='retired' WHERE allocation_id=${first}`.execute(
    db,
  );
  await expect(reserve()).rejects.toThrow("Device allocation mismatch");
});
