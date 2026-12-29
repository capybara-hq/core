import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { startTestPostgres } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type KernelSchemaDb, kernelDb } from "../../src/db/kernel-schema.js";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import { readRestartWork } from "../../src/device-access/restart/work.js";
import { KERNEL_MIGRATIONS_DIR } from "../../src/kernel.js";
import { seedRestartEnrollment } from "../device-access/restart-enrollment-fixture.js";
import { seedRestartWork } from "../device-access/restart-work-fixture.js";

let pg: Awaited<ReturnType<typeof startTestPostgres>>,
  pool: ReturnType<typeof createDb>,
  db: KernelSchemaDb,
  target: Awaited<ReturnType<typeof seedRestartEnrollment>>;

beforeAll(async () => {
  pg = await startTestPostgres();
  await migrate(pg.url, { schema: "capybara", dir: KERNEL_MIGRATIONS_DIR });
  pool = createDb(pg.url, 2);
  db = kernelDb(pool);
  target = await seedRestartEnrollment(db);
  await seedRestartWork(db, target);
  await sql`
    INSERT INTO capybara.orgs(id,slug,name) VALUES ('p','two','Two');
    INSERT INTO capybara.memberships(org_id,account_id,role) VALUES ('p','a','member');
    INSERT INTO capybara.devices(id,org_id,owner_kind,owner_account_id,provider)
      VALUES ('peer','o','personal','a','device-local'),('other','p','personal','a','device-local'),
        ('empty','o','personal','a','device-local');
    INSERT INTO capybara.device_machines(org_id,device_id,account_id,credential_hash,name,os,arch)
      SELECT org_id,id,'a',id,id,'darwin','arm64' FROM capybara.devices WHERE id<>'d';
    INSERT INTO capybara.conversations(id,org_id,device_id,account_id,kind,external)
      VALUES ('extra','o','d','a','external','{"extension":"local-agents","targetKey":"codex"}');
    INSERT INTO capybara.device_restart_cursors(org_id,device_id,account_id,machine_id,service,high_water)
      SELECT org_id,device_id,account_id,id,'local-agents.agents',9 FROM capybara.device_machines WHERE device_id<>'empty'
  `.execute(db);
  expect(await readRestartWork(db, target)).toHaveLength(3);
});
afterAll(async () => {
  await pool?.destroy();
  await pg?.stop();
});

async function generations(conn: KernelSchemaDb) {
  const { rows } = await sql<{ device_id: string; g: number; h: number }>`
    SELECT device_id,authority_generation::int AS g,high_water::int AS h
    FROM capybara.device_restart_cursors ORDER BY device_id
  `.execute(conn);
  expect(rows.map((r) => [r.device_id, r.h])).toEqual([
    ["d", 9],
    ["other", 9],
    ["peer", 9],
  ]);
  return rows.map((r) => r.g);
}

async function rollback(test: (tx: KernelSchemaDb) => Promise<void>) {
  const sentinel = new Error("roll back fixture");
  await expect(
    db.transaction().execute(async (tx) => {
      await sql`SET LOCAL search_path TO capybara,public`.execute(tx);
      await test(tx);
      throw sentinel;
    }),
  ).rejects.toBe(sentinel);
  expect(await generations(db)).toEqual([1, 1, 1]);
}

const command = `INSERT INTO sandbox_operation_intents
    (operation_id,org_id,account_id,device_id,ordinal,method,input_hash,input,epochs,provider,
     provider_version,deadline,retain_until,state,execution_id,outcome_unknown,tag,rules,instance_id,instance_created_at)
    VALUES ('cmd','o','a','d',0,'exec','hash','{}','{}','device-local','1',
    now(),now(),'revoked','execution',true,'11111111-2222-7333-8444-555555555555','{}','restart-instance',now())`;
const openRequest = `INSERT INTO device_host_decisions
    (id,org_id,device_id,account_id,kind,placement_id,scope)
    SELECT 'req',org_id,device_id,account_id,'request',placement_id,'{}' FROM device_service_placements`;
const orphanClaim = `INSERT INTO device_host_decisions
    (id,org_id,device_id,account_id,kind,placement_id,conversation_id,tree_id,turn_id,decision,scope,closed_at,dispatched_at)
    SELECT 'msg',org_id,device_id,account_id,'message',placement_id,'extra','old','t','{"outcome":"accepted"}','{}',now(),now()
    FROM device_service_placements`;
function stop(tree: string, settled = true) {
  return `INSERT INTO device_provider_stop_evidence
    (org_id,device_id,source_kind,source_id,target_kind,target_id,machine_id,epoch,settled_at)
    SELECT org_id,device_id,'binding','prior','tree','["'||placement_id||'","${tree}"]',machine_id,epoch,${settled ? "now()" : "NULL"}
    FROM device_service_placements`;
}
const orphanLaunch = `INSERT INTO device_local_launches
    (org_id,device_id,account_id,machine_id,epoch,conversation_id,instance_id,service,digest,placement_id,tree_id,
      binding_id,mode_id,mode_revision,host_consent_id,host_consent_revision,service_consent_id,service_consent_revision,
      outcome,death_reported,stop_acknowledged)
    SELECT org_id,device_id,account_id,machine_id,epoch,'extra','other','different.service',digest,placement_id,'old',
      'unlinked','mode',1,'host',1,'service',1,NULL,false,false FROM device_service_placements`;

it("fences entry into archive and keeps the increment after a pure unarchive", async () => {
  await rollback(async (tx) => {
    const rows = await readRestartWork(tx, target);
    await sql`UPDATE conversations SET archived_at=now() WHERE id='chat-tree_C'`.execute(tx);
    expect(await readRestartWork(tx, target)).toBeUndefined();
    expect(await generations(tx)).toEqual([2, 1, 1]);
    await sql`UPDATE conversations SET archived_at=NULL WHERE id='chat-tree_C'`.execute(tx);
    expect(await readRestartWork(tx, target)).toEqual(rows);
    expect(await generations(tx)).toEqual([2, 1, 1]);
  });
});

it.each([
  "project_path='/other'",
  "device_id='peer'",
  "external=external-'targetKey'",
  "deleted_at=now()",
])("still fences unarchive with a simultaneous change to %s", async (change) => {
  await rollback(async (tx) => {
    await sql`UPDATE conversations SET archived_at=now() WHERE id='chat-tree_C'`.execute(tx);
    await sql
      .raw(`UPDATE conversations SET archived_at=NULL, ${change} WHERE id='chat-tree_C'`)
      .execute(tx);
    expect(await readRestartWork(tx, target)).toBeUndefined();
    expect(await generations(tx)).toEqual([3, 1, 1]);
  });
});

it.each([
  [
    "device move",
    "UPDATE conversations SET device_id='peer' WHERE id='chat-tree_C'",
    "UPDATE conversations SET device_id='d' WHERE id='chat-tree_C'",
  ],
  [
    "instance replacement",
    `CREATE TEMP TABLE saved AS SELECT * FROM device_instances;
    DELETE FROM device_instances`,
    "INSERT INTO device_instances SELECT * FROM saved",
  ],
  [
    "path",
    "UPDATE conversations SET project_path='/other' WHERE id='chat-tree_C'",
    "UPDATE conversations SET project_path=NULL WHERE id='chat-tree_C'",
  ],
  [
    "agent",
    "UPDATE conversations SET external=external-'targetKey' WHERE id='chat-tree_C'",
    `UPDATE conversations SET external=external||'{"targetKey":"codex"}' WHERE id='chat-tree_C'`,
  ],
  [
    "instance",
    "UPDATE device_instances SET handle=NULL",
    `UPDATE device_instances SET handle='{"id":"restart-instance"}'`,
  ],
  [
    "abandonment",
    "UPDATE device_instances SET abandoned_at=now()",
    "UPDATE device_instances SET abandoned_at=NULL",
  ],
  ["open request", openRequest, "DELETE FROM device_host_decisions WHERE id='req'"],
  [
    "ended tree",
    `INSERT INTO device_host_decisions
    (id,org_id,device_id,account_id,kind,placement_id,scope,tree_id,closed_at,decision)
    SELECT 'req',org_id,device_id,account_id,'request',placement_id,'{}','tree_C',now(),'{"treeEnded":true}'
    FROM device_service_placements`,
    "DELETE FROM device_host_decisions WHERE id='req'",
  ],
  ["unmatched message", orphanClaim, "DELETE FROM device_host_decisions WHERE id='msg'"],
  [
    "unexpected launch",
    orphanLaunch,
    "DELETE FROM device_local_launches WHERE conversation_id='extra'",
  ],
  [
    "additional stop",
    stop("old", false),
    "DELETE FROM device_provider_stop_evidence WHERE source_id='prior'",
  ],
  [
    "extra stop settled",
    stop("old", false),
    "UPDATE device_provider_stop_evidence SET settled_at=now() WHERE source_id='prior'",
  ],
  [
    "extra stop retired",
    stop("old", false),
    "UPDATE device_provider_stop_evidence SET retired_at=now() WHERE source_id='prior'",
  ],
  [
    "missing stop",
    `CREATE TEMP TABLE saved AS SELECT * FROM device_provider_stop_evidence WHERE source_id='binding-tree_C';
   DELETE FROM device_provider_stop_evidence WHERE source_id='binding-tree_C'`,
    "INSERT INTO device_provider_stop_evidence SELECT * FROM saved",
  ],
  [
    "conflicting settlement",
    stop("tree_C"),
    "DELETE FROM device_provider_stop_evidence WHERE source_id='prior'",
  ],
  ["unresolved command", command, "UPDATE sandbox_operation_intents SET revoke_acknowledged=true"],
])("fences a reversible change to %s", async (_, away, back) => {
  await rollback(async (tx) => {
    const rows = await readRestartWork(tx, target);
    await sql.raw(away).execute(tx);
    expect(await readRestartWork(tx, target)).toBeUndefined();
    expect(await generations(tx)).toEqual([2, 1, 1]);
    await sql.raw(back).execute(tx);
    expect(await readRestartWork(tx, target)).toEqual(rows);
    expect(await generations(tx)).toEqual([3, 1, 1]);
  });
});

it("fences an orphan becoming active when it moves from another placement", async () => {
  await rollback(async (tx) => {
    await sql.raw(openRequest).execute(tx);
    await sql`UPDATE device_host_decisions SET placement_id=NULL WHERE id='req'`.execute(tx);
    expect(await generations(tx)).toEqual([3, 1, 1]);
    await sql`UPDATE device_host_decisions SET placement_id='unrelated' WHERE id='req'`.execute(tx);
    expect(await generations(tx)).toEqual([3, 1, 1]);
    await sql`UPDATE device_host_decisions SET placement_id=${target.placementId} WHERE id='req'`.execute(
      tx,
    );
    expect(await generations(tx)).toEqual([4, 1, 1]);
  });
});

it("keeps the cursor available to an unarchive until offboarding locks conversations", async () => {
  await rollback(async (tx) => {
    await sql`SELECT id FROM devices WHERE org_id='o' AND owner_account_id='a'
      ORDER BY id FOR NO KEY UPDATE`.execute(tx);
    await sql`DELETE FROM memberships WHERE org_id='o' AND account_id='a'`.execute(tx);
    // A concurrent conversation writer can still take the cursor in that order.
    await db.transaction().execute(async (other) => {
      await sql`SELECT id FROM capybara.conversations WHERE id='chat-tree_C'
        FOR NO KEY UPDATE NOWAIT`.execute(other);
      const result = await sql`SELECT FROM capybara.device_restart_cursors WHERE device_id='d'
        FOR NO KEY UPDATE NOWAIT`.execute(other);
      expect(result.rows).toHaveLength(1);
    });
    await sql`SELECT id FROM conversations WHERE org_id='o' AND account_id='a'
      FOR NO KEY UPDATE`.execute(tx);
    await sql`UPDATE devices SET deleted_at=now() WHERE org_id='o' AND owner_account_id='a'`.execute(
      tx,
    );
    expect(await generations(tx)).toEqual([2, 1, 2]);
  });
});

it("fences removal of a settlement at the sealed placement even after a claim is pruned", async () => {
  await rollback(async (tx) => {
    await sql.raw(stop("old")).execute(tx);
    await sql.raw(orphanClaim).execute(tx);
    expect(await generations(tx)).toEqual([1, 1, 1]);
    expect(await readRestartWork(tx, target)).toHaveLength(3);
    await sql`DELETE FROM device_provider_stop_evidence WHERE source_id='prior'`.execute(tx);
    expect(await readRestartWork(tx, target)).toBeUndefined();
    await sql.raw(stop("old")).execute(tx);
    expect(await readRestartWork(tx, target)).toHaveLength(3);
    expect(await generations(tx)).toEqual([3, 1, 1]);
    await sql`DELETE FROM device_host_decisions WHERE id='msg';
    DELETE FROM device_provider_stop_evidence WHERE source_id='prior'`.execute(tx);
    expect(await generations(tx)).toEqual([4, 1, 1]);
  });
});

it("tracks both devices on an unresolved move but ignores retries, completion pruning and absent cursors", async () => {
  await rollback(async (tx) => {
    await sql.raw(command).execute(tx);
    await sql`UPDATE sandbox_operation_intents SET device_id='peer';
    UPDATE sandbox_operation_intents SET reconcile_attempt=2, state='revoked', updated_at=now()`.execute(
      tx,
    );
    expect(await generations(tx)).toEqual([3, 1, 2]);
    await sql`UPDATE sandbox_operation_intents SET device_id='empty';
    UPDATE sandbox_operation_intents SET state='completed';
    UPDATE sandbox_operation_intents SET device_id='d';
    DELETE FROM sandbox_operation_intents`.execute(tx);
    expect(await generations(tx)).toEqual([3, 1, 3]);
  });
});

it("ignores boot, instance reports, unrelated conversations, accepted follow-ups and closed requests", async () => {
  await rollback(async (tx) => {
    const rows = await readRestartWork(tx, target);
    await sql`
    INSERT INTO device_provider_stop_evidence(org_id,device_id,source_kind,source_id,target_kind,target_id,machine_id,epoch,settled_at)
      SELECT org_id,device_id,'binding','prior','tree','["elsewhere","old"]',machine_id,epoch,now()
      FROM device_service_placements;
    DELETE FROM device_provider_stop_evidence WHERE source_id='prior';
    UPDATE devices SET report_at=now();
    UPDATE device_machines SET last_seen_at=now(),program_run_id=gen_random_uuid(),boot_id=gen_random_uuid();
    UPDATE device_instances SET status='suspended',last_used_at=now(),handle=handle||'{"label":"new"}';
    UPDATE device_instances SET status='running';
    UPDATE conversations SET external=external||'{"label":"Updated"}',external_delivered_seq=2;
    UPDATE conversations SET archived_at=now() WHERE id='extra';
    UPDATE memberships SET role='member',updated_at=now();
    INSERT INTO device_host_decisions
      (id,org_id,device_id,account_id,kind,placement_id,conversation_id,tree_id,turn_id,decision,scope,closed_at,dispatched_at)
      SELECT 'follow',org_id,device_id,account_id,'message',placement_id,'chat-tree_C','tree_C','next',
       '{"outcome":"accepted"}','{}',now(),now() FROM device_service_placements;
    INSERT INTO device_host_decisions(id,org_id,device_id,account_id,kind,placement_id,scope,closed_at)
      SELECT 'unrelated',org_id,device_id,account_id,'request','other','{}'::jsonb,NULL FROM device_service_placements
      UNION ALL SELECT 'closed',org_id,device_id,account_id,'request',placement_id,'{}'::jsonb,now() FROM device_service_placements;
    DELETE FROM device_host_decisions WHERE id IN ('unrelated','closed','follow')
  `.execute(tx);
    expect(await readRestartWork(tx, target)).toEqual(rows);
    expect(await generations(tx)).toEqual([1, 1, 1]);
  });
});

it("applies twice without resetting cursors or escaping the writer's forced org scope", async () => {
  const migration = await readFile(
    new URL("../../src/migrations/0321_device_restart_sources.sql", import.meta.url),
    "utf8",
  );
  const role = sql.id(`restart_${randomUUID()}`);
  await rollback(async (tx) => {
    await sql.raw(migration).execute(tx);
    await sql`CREATE ROLE ${role} NOSUPERUSER NOBYPASSRLS`.execute(tx);
    await sql`GRANT USAGE ON SCHEMA capybara TO ${role}`.execute(tx);
    await sql`GRANT SELECT, UPDATE ON sandbox_operation_intents,device_restart_cursors TO ${role}`.execute(
      tx,
    );
    await sql.raw(command).execute(tx);
    await sql`SET LOCAL ROLE ${role}`.execute(tx);
    await sql`SET LOCAL capybara.rls='enforce';SET LOCAL capybara.scope='org';SET LOCAL capybara.org_id='p'`.execute(
      tx,
    );
    const denied =
      await sql`UPDATE sandbox_operation_intents SET revoke_acknowledged=true RETURNING 1`.execute(
        tx,
      );
    expect(denied.rows).toHaveLength(0);
    await sql`SET LOCAL capybara.org_id='o'`.execute(tx);
    await sql`UPDATE sandbox_operation_intents SET revoke_acknowledged=true`.execute(tx);
    const visible =
      await sql`SELECT device_id,authority_generation::int AS gen FROM device_restart_cursors ORDER BY device_id`.execute(
        tx,
      );
    expect(visible.rows).toEqual([
      { device_id: "d", gen: 3 },
      { device_id: "peer", gen: 1 },
    ]);
    await sql`RESET ROLE; SET LOCAL capybara.scope='platform'`.execute(tx);
    expect(await generations(tx)).toEqual([3, 1, 1]);
  });
});

async function committedFixture(
  run: (client: KernelSchemaDb, enrollment: typeof target) => Promise<void>,
) {
  // Both transactions must commit. Keep this database separate from the rollback fixture.
  const isolated = await startTestPostgres();
  const separate = createDb(isolated.url, 2);
  const client = kernelDb(separate);
  try {
    await migrate(isolated.url, { schema: "capybara", dir: KERNEL_MIGRATIONS_DIR });
    const enrollment = await seedRestartEnrollment(client);
    await seedRestartWork(client, enrollment);
    await run(client, enrollment);
  } finally {
    await separate.destroy();
    await isolated.stop();
  }
}

it("lets unarchive finish while offboarding holds the pending relogin cursor", async () => {
  await committedFixture(async (client) => {
    await sql`INSERT INTO capybara.device_restart_cursors(org_id,device_id,account_id,machine_id,service)
      SELECT org_id,device_id,account_id,id,'local-agents.agents' FROM capybara.device_machines;
      UPDATE capybara.conversations SET archived_at=now() WHERE id='chat-tree_C';
      INSERT INTO capybara.device_relogin (org_id,device_id,candidate_hash,code_hash,predecessor_id,
        account_id,session_id,provider,machine,expires_at)
      SELECT org_id,device_id,repeat('a',64),repeat('b',64),id,
        account_id,'session','device-local','{}',now()+interval '1 minute'
      FROM capybara.device_machines WHERE device_id='d'`.execute(client);
    await client.transaction().execute(async (remover) => {
      await sql`SELECT id FROM capybara.devices WHERE id='d' FOR NO KEY UPDATE;
        UPDATE capybara.device_relogin SET outcome='cancelled',account_id=NULL,
          session_id=NULL,provider=NULL,machine=NULL,expires_at=NULL;
        DELETE FROM capybara.memberships WHERE org_id='o' AND account_id='a'`.execute(remover);
      await client.transaction().execute(async (writer) => {
        // The outer transaction deliberately retains the cursor until this writer finishes.
        await sql`SET LOCAL lock_timeout='1s'`.execute(writer);
        const result = await sql`UPDATE capybara.conversations SET archived_at=NULL
          WHERE id='chat-tree_C' AND archived_at IS NOT NULL RETURNING id`.execute(writer);
        expect(result.rows).toHaveLength(1);
      });
      await sql`SELECT id FROM capybara.conversations WHERE account_id='a' FOR NO KEY UPDATE NOWAIT;
        UPDATE capybara.devices SET deleted_at=now() WHERE id='d'`.execute(remover);
    });
    const cursor = await client
      .selectFrom("device_restart_cursors")
      .select("authority_generation")
      .executeTakeFirstOrThrow();
    expect(cursor.authority_generation).toBe("5");
  });
});

it("fences a settlement removal racing a newly committed historical claim", async () => {
  await committedFixture(async (client, enrollment) => {
    await client.transaction().execute(async (tx) => {
      await sql`SET LOCAL search_path TO capybara,public`.execute(tx);
      await sql.raw(stop("old")).execute(tx);
      await sql`INSERT INTO device_restart_cursors(org_id,device_id,account_id,machine_id,service)
        SELECT org_id,device_id,account_id,id,'local-agents.agents' FROM device_machines`.execute(
        tx,
      );
    });
    await client.transaction().execute(async (remover) => {
      await sql`DELETE FROM capybara.device_provider_stop_evidence WHERE source_id='prior'`.execute(
        remover,
      );
      await client.transaction().execute(async (writer) => {
        await sql`SET LOCAL search_path TO capybara,public`.execute(writer);
        await sql.raw(orphanClaim).execute(writer);
        expect(await readRestartWork(writer, enrollment)).toHaveLength(3);
      });
    });
    expect(await readRestartWork(client, enrollment)).toBeUndefined();
    const cursor = await client
      .selectFrom("device_restart_cursors")
      .select("authority_generation")
      .executeTakeFirstOrThrow();
    expect(cursor.authority_generation).toBe("2");
  });
});
