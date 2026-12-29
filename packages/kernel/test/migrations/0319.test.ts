import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { startTestPostgres } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, expect, it } from "vitest";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import { KERNEL_MIGRATIONS_DIR } from "../../src/kernel.js";

let pg: Awaited<ReturnType<typeof startTestPostgres>>, db: ReturnType<typeof createDb>;
type Db = ReturnType<typeof createDb>;

beforeAll(async () => {
  pg = await startTestPostgres();
  await migrate(pg.url, { schema: "capybara", dir: KERNEL_MIGRATIONS_DIR });
  db = createDb(pg.url, 2);
  await sql`
    INSERT INTO capybara.orgs (id,slug,name) VALUES ('one','one','One'),('two','two','Two');
    INSERT INTO capybara.accounts (id,display_name) VALUES ('a','Alice'),('b','Bob');
    INSERT INTO capybara.devices (id,org_id,owner_kind,owner_account_id,provider)
      VALUES ('dev','one','personal','a','device-local'),('other','two','personal','a','device-local'),
             ('peer','one','personal','a','device-docker'),('empty','one','personal','a','device-local');
    INSERT INTO capybara.device_machines (org_id,device_id,account_id,credential_hash,name,os,arch,
      consent,consent_revision,debt_commitment)
      SELECT org_id,id,'a',id,'Test','darwin','arm64','{"epoch":"first"}',1,repeat('a',64)
      FROM capybara.devices;
    INSERT INTO capybara.conversations (id,org_id,account_id,kind,external)
      VALUES ('c','one','a','external','{}'),('unrelated','one','a','external','{}');
    INSERT INTO capybara.device_work_bindings (org_id,device_id,account_id,machine_id,epoch,id,
      instance_id,conversation_id,service,placement_id,tree_id,required_scope,status)
      SELECT org_id,device_id,'a',id,'first',device_id,'instance','c','local-agents.agents','placement',
        'tree','{"initiator":"person"}','stopping' FROM capybara.device_machines WHERE org_id='one';
    INSERT INTO capybara.device_restart_cursors (org_id,device_id,account_id,machine_id,service)
      SELECT org_id,device_id,account_id,id,'local-agents.agents'
      FROM capybara.device_machines WHERE device_id <> 'empty';
  `.execute(db);
});
afterAll(async () => {
  await db?.destroy();
  await pg?.stop();
});

async function generations(conn: Db) {
  const { rows } = await sql<{ n: number }>`SELECT authority_generation::int AS n
    FROM capybara.device_restart_cursors ORDER BY device_id`.execute(conn);
  return rows.map((row) => row.n);
}

// Each case sees the same fixtures. A failed writer must leave every cursor untouched.
async function rolledBack(check: (conn: Db) => Promise<void>) {
  const rollback = new Error("roll back fixtures");
  await db
    .transaction()
    .execute(async (tx) => {
      await sql`SET LOCAL search_path TO capybara, public`.execute(tx);
      await check(tx);
      throw rollback;
    })
    .catch((error: unknown) => {
      if (error !== rollback) throw error;
    });
  expect(await generations(db)).toEqual([1, 1, 1]);
}

it("advances the generation through each authority change and restoration", async () => {
  await rolledBack(async (tx) => {
    const changes = [
      ["devices", "id", "logged_out_at=now()", "logged_out_at=NULL"],
      ["devices", "id", "provider='other'", "provider='device-local'"],
      ["devices", "id", "deleted_at=now()", "deleted_at=NULL"],
      [
        "device_machines",
        "device_id",
        'consent=\'{"epoch":"new"}\'',
        'consent=\'{"epoch":"first"}\'',
      ],
      ["device_machines", "device_id", "consent_revision=2", "consent_revision=1"],
      ["device_machines", "device_id", "credential_hash='new'", "credential_hash='dev'"],
      ["device_machines", "device_id", "debt_commitment=NULL", "debt_commitment=repeat('a',64)"],
      [
        "device_machines",
        "device_id",
        "pending_ceiling_reductions='[{}]'",
        "pending_ceiling_reductions='[]'",
      ],
      [
        "device_machines",
        "device_id",
        "debt_commitment=repeat('b',64)",
        "debt_commitment=repeat('a',64)",
      ],
      ["device_machines", "device_id", "debt_key_unavailable=true", "debt_key_unavailable=false"],
      ["device_machines", "device_id", "revoked_at=now()", "revoked_at=NULL"],
      ["device_machines", "device_id", "os='linux'", "os='darwin'"],
      [
        "device_machines",
        "device_id",
        "legacy_settlement_fence=gen_random_uuid()",
        "legacy_settlement_fence=NULL",
      ],
    ] as const;
    let expected = 1;
    for (const [table, key, ...edits] of changes) {
      for (const edit of edits) {
        await sql.raw(`UPDATE ${table} SET ${edit} WHERE ${key}='dev'`).execute(tx);
        expect(await generations(tx), edit).toEqual([++expected, 1, 1]);
      }
    }
  });
});

it("covers ownership changes and legacy fences on historical enrollments", async () => {
  await rolledBack(async (tx) => {
    await sql`
      UPDATE devices SET owner_account_id='b' WHERE id='other';
      UPDATE devices SET owner_account_id='a' WHERE id='other';
      INSERT INTO device_machines (org_id,device_id,account_id,credential_hash,name,os,arch,revoked_at)
        VALUES ('one','dev','a','historical','Old','darwin','arm64',now());
    `.execute(tx);
    expect(await generations(tx)).toEqual([1, 3, 1]);
    await sql`
      UPDATE device_machines SET legacy_settlement_fence=gen_random_uuid() WHERE credential_hash='historical';
      DELETE FROM device_machines WHERE credential_hash='historical';
    `.execute(tx);
    expect(await generations(tx)).toEqual([3, 3, 1]);
  });
});

it("ignores the reconnect, program and boot observations expected around a restart", async () => {
  await rolledBack(async (tx) => {
    await sql`
      UPDATE devices SET name='renamed-' || id, updated_at=now(), report_at=now();
      UPDATE device_machines SET last_seen_at=now(), program_run_id=gen_random_uuid(),
        boot_id=gen_random_uuid(), program_version='test', os=os, consent=consent, debt_commitment=debt_commitment;
      UPDATE device_machines SET revoked_at=now() WHERE device_id='empty';
      INSERT INTO device_person_modes (org_id,device_id,account_id,conversation_id,id,agent,mode,root,decision)
         VALUES ('one','dev','a','unrelated','m','tool','read','/root','{}');
      INSERT INTO device_owner_consents (org_id,device_id,account_id,machine_id,epoch,id,kind,service,files_digest,decision)
        SELECT org_id,device_id,'a',id,'first','other','service','other.service','old','{}'
        FROM device_machines WHERE device_id='dev';
    `.execute(tx);
    expect(await generations(tx)).toEqual([1, 1, 1]);
  });
});

it("invalidates for both service grants, exact person modes and dependencies, including deletion", async () => {
  await rolledBack(async (tx) => {
    await sql`
      INSERT INTO device_owner_consents (org_id,device_id,account_id,machine_id,epoch,id,kind,decision)
        SELECT org_id,device_id,'a',id,'first','host','hostServices','{}'
        FROM device_machines WHERE device_id='dev';
      INSERT INTO device_owner_consents (org_id,device_id,account_id,machine_id,epoch,id,kind,service,files_digest,decision)
        SELECT org_id,device_id,'a',id,'first','local','service','local-agents.agents','files','{}'
        FROM device_machines WHERE device_id='dev';
      INSERT INTO device_person_modes (org_id,device_id,account_id,conversation_id,id,agent,mode,root,decision)
        VALUES ('one','dev','a','c','m','tool','read','/root','{}');
      INSERT INTO device_work_dependencies (org_id,binding_id,authority_kind,authority_id,revision,required_scope)
        VALUES ('one','dev','person-mode','m',1,'{}');
    `.execute(tx);
    expect(await generations(tx)).toEqual([5, 1, 1]);
    await sql`
      UPDATE device_owner_consents SET revoked_at=now(),revoked_reason='withdrawn';
      UPDATE device_owner_consents SET revoked_at=NULL,revoked_reason=NULL;
      UPDATE device_person_modes SET root='/updated';
      UPDATE device_person_modes SET root='/root';
      UPDATE device_work_dependencies SET authority_kind='delegation';
      UPDATE device_work_dependencies SET authority_kind='person-mode';
    `.execute(tx);
    expect(await generations(tx)).toEqual([13, 1, 1]);
    await sql`
      UPDATE device_work_dependencies SET binding_id='peer';
      UPDATE device_work_dependencies SET binding_id='dev';
    `.execute(tx);
    expect(await generations(tx)).toEqual([15, 1, 3]);
    await sql`
      DELETE FROM device_work_dependencies;
      DELETE FROM device_person_modes;
      DELETE FROM device_owner_consents;
    `.execute(tx);
    expect(await generations(tx)).toEqual([19, 1, 3]);
  });
});

it("covers detached enrollment debt and withdrawal fences without reacting to worker pagination", async () => {
  await rolledBack(async (tx) => {
    await sql`
      INSERT INTO device_enrollment_debts (org_id,device_id,account_id,machine_id,epoch,id,tag,instance_id)
        VALUES ('one','dev','a',gen_random_uuid(),'old','detached','tag','i');
      DELETE FROM device_enrollment_debts;
      INSERT INTO device_withdrawals (org_id,id,scope,provider)
        VALUES ('one','w','platform-provider','device-local');
      UPDATE device_withdrawals SET state='running',phase='directory',cursor='cursor';
    `.execute(tx);
    expect(await generations(tx)).toEqual([4, 1, 1]);
    await sql`
      UPDATE device_withdrawals SET state='complete',phase='done';
      INSERT INTO device_withdrawals (org_id,id,scope) VALUES ('one','org','org');
      DELETE FROM device_withdrawals;
    `.execute(tx);
    expect(await generations(tx)).toEqual([7, 1, 3]);
  });
});

it("preserves the writer's org boundary under enforced RLS", async () => {
  await rolledBack(async (tx) => {
    const role = sql.id(`restart_${randomUUID()}`);
    await sql`CREATE ROLE ${role} NOSUPERUSER NOBYPASSRLS`.execute(tx);
    await sql`GRANT USAGE ON SCHEMA capybara TO ${role}`.execute(tx);
    await sql`GRANT SELECT, UPDATE ON device_machines,device_restart_cursors TO ${role}`.execute(
      tx,
    );
    await sql`SET LOCAL ROLE ${role}`.execute(tx);
    await sql`SET LOCAL capybara.rls='enforce'; SET LOCAL capybara.scope='org';
      SET LOCAL capybara.org_id='two'; UPDATE device_machines SET consent_revision=2`.execute(tx);
    expect(await generations(tx)).toEqual([2]);
    await sql`RESET ROLE`.execute(tx);
    expect(await generations(tx)).toEqual([1, 2, 1]);
  });
});

it("retains an interrupted handoff across cancellation and migration reapplication", async () => {
  const migration = await readFile(
    new URL("../../src/migrations/0319_device_restart_identity.sql", import.meta.url),
    "utf8",
  );
  await rolledBack(async (tx) => {
    await sql`
      INSERT INTO device_relogin (org_id,device_id,candidate_hash,code_hash,predecessor_id,
        account_id,session_id,provider,machine,expires_at)
        SELECT org_id,device_id,repeat('a',64),repeat('b',64),id,
          account_id,'session','device-local','{}',now()+interval '1 minute'
        FROM device_machines WHERE device_id='dev';
    `.execute(tx);
    await sql.raw(migration).execute(tx);
    expect(await generations(tx)).toEqual([2, 1, 1]);
    await sql`
      UPDATE device_relogin SET outcome='cancelled',account_id=NULL,
        session_id=NULL,provider=NULL,machine=NULL,expires_at=NULL;
      DELETE FROM device_relogin;
    `.execute(tx);
    expect(await generations(tx)).toEqual([3, 1, 1]);
  });
});

it("serializes two different authority writers on the same cursor without losing either change", async () => {
  await sql`INSERT INTO capybara.device_restart_cursors (org_id,device_id,account_id,machine_id,service)
    SELECT org_id,device_id,account_id,id,'local-agents.agents'
    FROM capybara.device_machines WHERE device_id='empty'`.execute(db);
  let writer: Promise<unknown> | undefined;
  try {
    await db.transaction().execute(async (tx) => {
      await sql`UPDATE capybara.devices SET logged_out_at=now() WHERE id='empty'`.execute(tx);
      writer = sql`UPDATE capybara.device_machines SET consent_revision=2
        WHERE device_id='empty'`.execute(db);
      // Query pg_locks afresh inside the open transaction, without a cached statistics snapshot.
      await expect
        .poll(async () => {
          const { rows } = await sql`SELECT 1 FROM pg_locks WHERE NOT granted
          AND pg_backend_pid() = ANY(pg_blocking_pids(pid))`.execute(tx);
          return rows.length;
        })
        .toBeGreaterThan(0);
    });
    await writer;
    expect(await generations(db)).toEqual([1, 3, 1, 1]);
  } finally {
    await writer;
    await sql`
      UPDATE capybara.device_machines SET revoked_at=now() WHERE device_id='empty';
      DELETE FROM capybara.device_restart_cursors WHERE device_id='empty';
      UPDATE capybara.device_machines SET revoked_at=NULL, consent_revision=1 WHERE device_id='empty';
      UPDATE capybara.devices SET logged_out_at=NULL WHERE id='empty';
    `.execute(db);
  }
});
