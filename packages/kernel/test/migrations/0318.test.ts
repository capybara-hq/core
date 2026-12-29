import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { startTestPostgres } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import { KERNEL_MIGRATIONS_DIR } from "../../src/kernel.js";

let pg: Awaited<ReturnType<typeof startTestPostgres>>, db: ReturnType<typeof createDb>;

beforeAll(async () => {
  pg = await startTestPostgres();
  await migrate(pg.url, { schema: "capybara", dir: KERNEL_MIGRATIONS_DIR });
  db = createDb(pg.url, 2);
  await sql`
    INSERT INTO capybara.orgs (id,slug,name) VALUES ('one','one','One'),('two','two','Two');
    INSERT INTO capybara.accounts (id,display_name) VALUES ('a','Alice'),('b','Bob');
    INSERT INTO capybara.devices (id,org_id,owner_kind,owner_account_id)
      VALUES ('primary','one','personal','a'),('second','one','personal','a'),
             ('foreign','two','personal','b'),('fresh','one','personal','a');
    INSERT INTO capybara.device_machines (org_id,device_id,account_id,credential_hash,name,os,arch)
      SELECT org_id,id,owner_account_id,id,id,'darwin','arm64' FROM capybara.devices;
    INSERT INTO capybara.conversations (id,org_id,account_id,kind,external)
      VALUES ('chat','one','a','external','{}');
    INSERT INTO capybara.device_restart_cursors (org_id,device_id,account_id,machine_id,service,high_water)
      SELECT org_id,device_id,account_id,id,'local-agents.agents',7 FROM capybara.device_machines
      WHERE device_id <> 'fresh';
  `.execute(db);
});
afterAll(async () => {
  await db?.destroy();
  await pg?.stop();
});

beforeEach(async () => {
  await sql`
    DELETE FROM capybara.device_host_services;
    DELETE FROM capybara.device_host_decisions;
    DELETE FROM capybara.device_work_bindings;
    DELETE FROM capybara.device_local_launches;
    DELETE FROM capybara.device_service_placements;
    INSERT INTO capybara.device_service_placements
      (org_id,device_id,account_id,machine_id,epoch,extension,service,digest,placement_id,generation,status,spec)
      SELECT org_id,device_id,account_id,id,'epoch','local-agents','agents','old','slot',1,'sealed','{}'
      FROM capybara.device_machines WHERE device_id='primary';
    INSERT INTO capybara.device_work_bindings
      (org_id,device_id,account_id,machine_id,epoch,id,instance_id,conversation_id,service,placement_id,tree_id,required_scope,status)
      SELECT org_id,device_id,account_id,id,'epoch','work','instance','chat','local-agents.agents','slot','tree','{}','stopping'
      FROM capybara.device_machines WHERE device_id='primary';
    INSERT INTO capybara.device_host_decisions
      (id,org_id,device_id,account_id,conversation_id,kind,placement_id,tree_id,turn_id,scope,dispatched_at,decision)
      VALUES ('dispatch','one','primary','a','chat','message','slot','tree','first','{}',now(),'{"launch":true,"outcome":"accepted"}'),
             ('review','one','primary','a','chat','start',NULL,NULL,'first','{"service":"local-agents.agents"}',NULL,'{"allow":true}');
    INSERT INTO capybara.device_local_launches
      (org_id,device_id,account_id,machine_id,epoch,conversation_id,instance_id,service,digest,placement_id,tree_id,
       binding_id,mode_id,mode_revision,host_consent_id,host_consent_revision,service_consent_id,service_consent_revision,
       outcome,death_reported,stop_acknowledged)
      SELECT org_id,device_id,account_id,id,'epoch','chat','instance','local-agents.agents','old','slot','tree',
        'work','mode',1,'host',1,'service',1,'accepted',false,false
      FROM capybara.device_machines WHERE device_id='primary';
  `.execute(db);
});

async function generations() {
  const result = await sql<{ device_id: string; generation: number; high_water: string }>`
    SELECT device_id,authority_generation::integer AS generation,high_water
    FROM capybara.device_restart_cursors ORDER BY device_id
  `.execute(db);
  expect(result.rows.map((r) => r.device_id)).toEqual(["foreign", "primary", "second"]);
  for (const row of result.rows) expect(row.high_water).toBe("7");
  return result.rows.map((r) => r.generation);
}

async function checkChange(query: string, primary: number, second = 0) {
  const before = await generations();
  await sql.raw(query).execute(db);
  const after = await generations();
  expect(after.map((n, i) => n - (before[i] ?? 0))).toEqual([0, primary, second]);
}

it.each([
  ["service seal", "device_service_placements", "status='ready'", "status='sealed'"],
  ["successor", "device_service_placements", "next_spec='{}'", "next_spec=NULL"],
  ["work set", "device_work_bindings", "tree_id='swap'", "tree_id='tree'"],
  ["binding revision", "device_work_bindings", "revision=2", "revision=1"],
  [
    "ordinary stop",
    "device_work_bindings",
    "status='stopped', stopped_at=now()",
    "status='stopping', stopped_at=NULL",
  ],
  [
    "launch acknowledgment",
    "device_local_launches",
    "stop_acknowledged=true",
    "stop_acknowledged=false",
  ],
  ["accepted launch", "device_local_launches", "outcome=NULL", "outcome='accepted'"],
  [
    "dispatch",
    "device_host_decisions",
    "dispatched_at=NULL WHERE id='dispatch'",
    "dispatched_at=created_at WHERE id='dispatch'",
  ],
  [
    "service approval",
    "device_host_decisions",
    "decision=NULL WHERE id='review'",
    "decision='{\"allow\":true}' WHERE id='review'",
  ],
])(
  "invalidates %s changes even when reverted in one transaction",
  async (_, table, change, restore) => {
    await checkChange(
      `UPDATE capybara.${table} SET ${change}; UPDATE capybara.${table} SET ${restore}`,
      2,
    );
  },
);

it.each([
  ["device_service_placements", "extension='different'", "extension='local-agents'"],
  ["device_local_launches", "service='different.agents'", "service='local-agents.agents'"],
  [
    "device_host_decisions",
    "kind='request' WHERE id='dispatch'",
    "kind='message' WHERE id='dispatch'",
  ],
  [
    "device_host_decisions",
    "scope='{}' WHERE id='review'",
    "scope='{\"service\":\"local-agents.agents\"}' WHERE id='review'",
  ],
])(
  "counts changes entering and leaving the protected set in %s via %s",
  async (table, change, restore) => {
    await checkChange(`UPDATE capybara.${table} SET ${change}`, 1);
    await checkChange(`UPDATE capybara.${table} SET ${restore}`, 1);
  },
);

it.each([
  "device_service_placements",
  "device_local_launches",
  "device_host_decisions",
  "device_work_bindings",
])("tracks both sides of a move and a deletion in %s", async (table) => {
  if (table === "device_host_decisions" || table === "device_local_launches") {
    await sql`INSERT INTO capybara.device_work_bindings
      (org_id,device_id,account_id,machine_id,epoch,id,instance_id,conversation_id,service,placement_id,tree_id,required_scope,status)
      SELECT org_id,device_id,account_id,id,'epoch','work2','instance','chat','local-agents.agents','slot','tree','{}','stopping'
      FROM capybara.device_machines WHERE device_id='second'`.execute(db);
  }
  const filter = table === "device_host_decisions" ? "WHERE id='dispatch'" : "";
  const enrollment =
    table === "device_host_decisions"
      ? ""
      : ", machine_id=(SELECT id FROM capybara.device_machines WHERE device_id='second')";
  await checkChange(`UPDATE capybara.${table} SET device_id='second'${enrollment} ${filter}`, 1, 1);
  await checkChange(`DELETE FROM capybara.${table} ${filter}`, 0, 1);
});

it("counts a replacement reservation and the 0311 trigger deleting the previous evidence", async () => {
  await checkChange(
    `INSERT INTO capybara.device_work_bindings
    (org_id,device_id,account_id,machine_id,epoch,id,instance_id,conversation_id,service,placement_id,tree_id,required_scope,status)
    SELECT org_id,device_id,account_id,id,'epoch','new','instance','chat','local-agents.agents','slot','new-tree','{}','dispatching'
    FROM capybara.device_machines WHERE device_id='primary'`,
    2,
  );
  expect((await sql`SELECT FROM capybara.device_local_launches`.execute(db)).rows).toHaveLength(0);
});

it("observes other pending work without invalidating on stopped history pruning", async () => {
  await checkChange(
    `INSERT INTO capybara.device_work_bindings
    (org_id,device_id,account_id,machine_id,epoch,id,instance_id,tag,required_scope,status)
    SELECT org_id,device_id,account_id,id,'epoch','extra','instance','command','{}','running'
    FROM capybara.device_machines WHERE device_id='primary'`,
    1,
  );
  await checkChange(
    "UPDATE capybara.device_work_bindings SET status='stopped', stopped_at=now() WHERE id='extra'",
    1,
  );
  await checkChange("DELETE FROM capybara.device_work_bindings WHERE id='extra'", 0);
});

it("ignores repair timestamps, no-op writes, unrelated reviews and devices without cursors", async () => {
  await checkChange(
    `
    UPDATE capybara.device_work_bindings SET updated_at=created_at+interval '1 minute';
    UPDATE capybara.device_service_placements SET updated_at=updated_at+interval '1 minute';
    UPDATE capybara.device_host_decisions SET decision=decision;
    UPDATE capybara.device_local_launches SET outcome=outcome;
    INSERT INTO capybara.device_service_placements
      (org_id,device_id,account_id,machine_id,epoch,extension,service,digest,placement_id,generation,status,spec)
      SELECT org_id,device_id,account_id,id,'epoch','different','agents','other','unrelated',1,'sealed','{}'
      FROM capybara.device_machines WHERE device_id='primary';
    INSERT INTO capybara.device_host_decisions(id,org_id,device_id,account_id,kind,scope) VALUES
      ('unrelated','one','primary','a','start','{"service":"different.agents"}'),
      ('answer','one','primary','a','request','{}'),
      ('fresh','one','fresh','a','start','{"service":"local-agents.agents"}');`,
    0,
  );
});

it("leaves actual repair writes intact and invalidates a simultaneous scope change", async () => {
  await checkChange(
    "UPDATE capybara.device_work_bindings SET updated_at=created_at+interval '1 minute'",
    0,
  );
  expect(
    (
      await sql`SELECT FROM capybara.device_work_bindings WHERE updated_at=created_at+interval '1 minute'`.execute(
        db,
      )
    ).rows,
  ).toHaveLength(1);
  await checkChange(
    'UPDATE capybara.device_work_bindings SET updated_at=now(),required_scope=\'{"initiator":"agent"}\'',
    1,
  );
});

it("supports migration replay without duplicating triggers or changing stored authority", async () => {
  const migration = await readFile(
    new URL("../../src/migrations/0318_device_restart_authority.sql", import.meta.url),
    "utf8",
  );
  await checkChange(`SET LOCAL search_path TO capybara,public; ${migration}`, 0);
  await checkChange("UPDATE capybara.device_work_bindings SET revision=2", 1);
});

it("participates in the writer's transaction and honors forced org scope", async () => {
  const before = await generations();
  const role = sql.id(`restart_${randomUUID()}`);
  await expect(
    db.transaction().execute(async (tx) => {
      await sql`CREATE ROLE ${role} NOSUPERUSER NOBYPASSRLS`.execute(tx);
      await sql`GRANT USAGE ON SCHEMA capybara TO ${role}`.execute(tx);
      await sql`GRANT SELECT,UPDATE ON capybara.device_restart_cursors,capybara.device_local_launches TO ${role}`.execute(
        tx,
      );
      await sql`GRANT SELECT ON capybara.device_work_bindings TO ${role}`.execute(tx);
      await sql`SET LOCAL ROLE ${role}`.execute(tx);
      await sql`SET LOCAL capybara.rls='enforce'; SET LOCAL capybara.scope='org'; SET LOCAL capybara.org_id='two'`.execute(
        tx,
      );
      const denied =
        await sql`UPDATE capybara.device_local_launches SET death_reported=true RETURNING 1`.execute(
          tx,
        );
      expect(denied.rows).toHaveLength(0);
      await sql`SET LOCAL capybara.org_id='one'`.execute(tx);
      await sql`UPDATE capybara.device_local_launches SET death_reported=true`.execute(tx);
      const result =
        await sql`SELECT device_id,authority_generation::integer AS gen FROM capybara.device_restart_cursors ORDER BY device_id`.execute(
          tx,
        );
      expect(result.rows).toEqual([
        { device_id: "primary", gen: Number(before[1]) + 1 },
        { device_id: "second", gen: before[2] },
      ]);
      throw new Error("rollback marker");
    }),
  ).rejects.toThrow("rollback marker");
  expect(await generations()).toEqual(before);
});

it("tracks the exact host stop marker, including installation and retirement", async () => {
  await checkChange(
    `INSERT INTO capybara.device_host_services
    (org_id,device_id,extension,service,placement_id) VALUES
    ('one','primary','other','agents','ignore'),
    ('one','primary','local-agents','agents','slot')`,
    1,
  );
  await checkChange("UPDATE capybara.device_host_services SET stop_owed_at=now()", 1);
  await checkChange(
    "UPDATE capybara.device_host_services SET stop_owed_at=stop_owed_at+interval '1 second'",
    1,
  );
  await checkChange("UPDATE capybara.device_host_services SET stop_owed_at=stop_owed_at", 0);
  await checkChange("UPDATE capybara.device_host_services SET placement_id='next'", 1);
  await checkChange("DELETE FROM capybara.device_host_services", 1);
});

it("tracks additional unfinished work without an enrollment identity", async () => {
  await checkChange(
    `INSERT INTO capybara.device_work_bindings
    (org_id,device_id,account_id,id,instance_id,conversation_id,service,placement_id,tree_id,required_scope,status,docker_allocation_id)
    VALUES ('one','primary','a','extra','instance','chat','other.service','other','extra','{}','running',gen_random_uuid())`,
    1,
  );
  await checkChange("DELETE FROM capybara.device_work_bindings WHERE id='extra'", 1);
});

it("ignores pruning a stopped conversation while another tree is still stopping on the same placement", async () => {
  await sql`
    UPDATE capybara.device_work_bindings SET status='stopped', stopped_at=now();
    UPDATE capybara.device_local_launches SET stop_acknowledged=true;
    INSERT INTO capybara.device_work_bindings
      (org_id,device_id,account_id,machine_id,epoch,id,instance_id,conversation_id,service,placement_id,tree_id,required_scope,status)
      SELECT org_id,device_id,account_id,id,'epoch','work2','instance','other','local-agents.agents','slot','other-tree','{}','stopping'
      FROM capybara.device_machines WHERE device_id='primary';
  `.execute(db);
  await checkChange("DELETE FROM capybara.device_work_bindings WHERE id='work'", 0);
  await checkChange("DELETE FROM capybara.device_host_decisions", 0);
  await checkChange("DELETE FROM capybara.device_local_launches", 0);
});

it("tracks a service-wide start without a conversation", async () => {
  await checkChange(
    `INSERT INTO capybara.device_host_decisions(id,org_id,device_id,account_id,kind,scope)
    VALUES ('direct','one','primary','a','start','{"service":"local-agents.agents"}')`,
    1,
  );
  await checkChange("DELETE FROM capybara.device_host_decisions WHERE id='direct'", 1);
});

it("keeps the increments from two independent writers on the same cursor", async () => {
  const before = await generations();
  await Promise.all([
    sql`UPDATE capybara.device_work_bindings SET revision=revision+1`.execute(db),
    sql`UPDATE capybara.device_service_placements SET generation=generation+1`.execute(db),
  ]);
  const after = await generations();
  expect(after.map((n, i) => n - (before[i] ?? 0))).toEqual([0, 2, 0]);
});

it("tracks conflicting evidence even when only the tree or binding still matches", async () => {
  await sql`
    UPDATE capybara.device_work_bindings SET conversation_id='substitution';
    UPDATE capybara.device_local_launches SET tree_id='other';
  `.execute(db);
  await checkChange(
    "UPDATE capybara.device_host_decisions SET decision=NULL WHERE id='dispatch'",
    1,
  );
  await checkChange("UPDATE capybara.device_local_launches SET death_reported=true", 1);
});
