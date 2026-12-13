import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { startTestPostgres } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb } from "../../src/db/pool.js";
import { KERNEL_MIGRATIONS_DIR } from "../../src/kernel.js";
import { migrateThrough } from "./migrate-through.js";

const tables = [
  "device_delegations",
  "device_owner_consents",
  "device_person_modes",
  "device_work_bindings",
  "device_work_dependencies",
];

const seed = sql`
  INSERT INTO capybara.orgs (id, slug, name) VALUES ('one','one','One'), ('two','two','Two');
  INSERT INTO capybara.accounts (id, display_name) VALUES ('a','Alice'), ('b','Bob');
  INSERT INTO capybara.devices (id, org_id, owner_kind, owner_account_id)
    VALUES ('dev','one','personal','a'), ('other','two','personal','b');
  INSERT INTO capybara.device_machines (org_id,device_id,account_id,credential_hash,name,os,arch)
    VALUES ('one','dev','a','hash','Test','linux','arm64');
  INSERT INTO capybara.conversations (id,org_id,account_id,kind,external)
    VALUES ('c','one','a','external','{}'), ('foreign','two','b','external','{}');
  INSERT INTO capybara.agents (id,org_id,visibility,owner_account_id,current_version)
    VALUES ('agent','one','org','a',1);
  INSERT INTO capybara.automations (id,org_id,account_id,agent_id,name,prompt,trigger,mode)
    VALUES ('task','one','a','agent','Task','Prompt','{"kind":"event"}','new');
`;

const legacy = sql`
  INSERT INTO capybara.runs (id,conversation_id,status,agent_version,trigger_account_id)
    VALUES ('run','c','completed',1,'a');
  INSERT INTO capybara.approvals
    (id,org_id,conversation_id,run_id,call_id,tool_key,spec_hash,requested_for,expires_at,kind,signature)
    VALUES ('ordinary','one','c','run','call','Read','spec','a',now(),'tool','{}'),
           ('ask','one','c','run','ask','Read','spec','a',now(),'signature',NULL);
  INSERT INTO capybara.permission_call_grants
    (id,org_id,root_conversation_id,conversation_id,device_id,account_id,run_id,call_id,
     tool_key,spec_hash,call_input_hash,resolved_input_hash,profile,profile_revision,
     scope_revision,authority_revision,binding_hash,expansion,expansion_hash,
     candidate_hash,scope_kind,source,review_event_seq)
    VALUES (gen_random_uuid(),'one','c','c','dev','a','run','call','Read','spec','input',
      'resolved','request-approval',1,'scope','authority','binding','{}','expansion',
      'candidate','directories-and-hosts','task-grant',42);
  INSERT INTO capybara.account_signing_keys
    (org_id,account_id,kind,alg,public_key_spki,client_name) VALUES ('one','a','app',-7,'pk','test');
  INSERT INTO capybara.device_signed_ops (org_id,device_id,seq,kind,payload)
    VALUES ('one','dev',1,'record','{}');
  INSERT INTO capybara.device_delegations
    (id,org_id,device_id,account_id,conversation_id,statement,signature,expires_at)
    VALUES ('old','one','dev','a','c','{}','{}',now()+interval '1 hour');
  INSERT INTO capybara.device_private_hosts (id,org_id,device_id,host,granted_by,signature)
    VALUES ('host','one','dev','intranet','a','{}');
  INSERT INTO capybara.conversation_device_directories
    (id,org_id,root_conversation_id,device_id,path,expires_at,signature)
    VALUES ('dir','one','c','dev','/dir',now()+interval '1 hour','{}');
  INSERT INTO capybara.device_projects (device_id,name,path,created_by,signature)
    VALUES ('dev','project','/path','a','{}');
  INSERT INTO capybara.outbox (queue,job_name,job_id,data)
    VALUES ('cap-kernel-maintenance','device-signed-ops','legacy','{}'),
           ('cap-kernel-maintenance','device-host-services-stop','stop','{}');
  INSERT INTO capybara.devices (id,org_id,owner_kind,owner_account_id)
    VALUES ('clean','one','personal','a'), ('host-only','one','personal','a'),
      ('tags-only','one','personal','a'), ('cloud','one','personal','a');
  INSERT INTO capybara.device_machines (org_id,device_id,account_id,credential_hash,name,os,arch)
    SELECT org_id,id,owner_account_id,id,id,'linux','arm64' FROM capybara.devices
      WHERE id IN ('other','clean','host-only','tags-only');
  UPDATE capybara.device_machines SET boot_id='old-boot' WHERE device_id='dev';
  UPDATE capybara.device_machines SET revoked_at=now() WHERE device_id='tags-only';
  INSERT INTO capybara.device_host_services (org_id,device_id,extension,service,stop_owed_at)
    VALUES ('one','dev','local-agents','agents',NULL),
           ('one','host-only','local-agents','agents','2025-01-01Z');
  INSERT INTO capybara.device_private_hosts (id,org_id,device_id,host,granted_by,revoked_at,kill_tags)
    VALUES ('prior','one','tags-only','prior','a','2025-01-01Z','{previous-tag}');
  INSERT INTO capybara.sandbox_operation_intents
    (operation_id,org_id,account_id,device_id,ordinal,method,input_hash,admission_hash,
     input,scope,epochs,provider,provider_version,instance_generation,deadline,retain_until,
     state,execution_id,execution_ref,revoke_acknowledged,outcome_unknown)
    SELECT i.operation_id,d.org_id,d.owner_account_id,d.id,0,i.method,'input','admission',
      '{}','{}','{}','provider','1','1',now(),now()+interval '1 day',i.state,'execution',
      CASE WHEN i.method='backgroundStart' THEN '{}'::jsonb END,i.acked,i.state='revoked' AND NOT i.acked
    FROM (VALUES ('fg','dev','exec','dispatching',false),
                 ('bg','dev','backgroundStart','background-running',false),
                 ('file','dev','writeFile','started-or-unknown',false),
                 ('waiting','dev','exec','admitted',false),
                 ('owed','other','exec','revoked',false),
                 ('settled','clean','exec','revoked',true),
                 ('done','clean','exec','completed',false),
                 ('external','cloud','exec','dispatching',false))
      AS i(operation_id,device_id,method,state,acked)
    JOIN capybara.devices d ON i.device_id=d.id;
  UPDATE capybara.device_machines SET consent='{}', consent_revision=1, pinned_keys='[]';
`;

describe.each(["upgrade", "fresh"])("0267 %s", (mode) => {
  let pg: Awaited<ReturnType<typeof startTestPostgres>>;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    pg = await startTestPostgres();
    db = createDb(pg.url, 2);
    if (mode === "upgrade") {
      await migrateThrough(pg.url, "0264");
      await seed.execute(db);
      await legacy.execute(db);
    }
    await migrateThrough(pg.url, "0267");
    if (mode === "fresh") await seed.execute(db);
  });
  afterAll(async () => {
    await db?.destroy();
    await pg?.stop();
  });

  it("fences only affected enrollments and never replaces a pending fence on repeat", async () => {
    const readFences = async () =>
      (
        await sql<{ device_id: string; fence: string; boot: string | null }>`
      SELECT device_id,legacy_settlement_fence AS fence,legacy_settlement_boot_id AS boot
      FROM capybara.device_machines WHERE legacy_settlement_fence IS NOT NULL ORDER BY device_id
    `.execute(db)
      ).rows;
    const fences = await readFences();
    const devices = mode === "upgrade" ? ["dev", "host-only", "other", "tags-only"] : [];
    expect(fences.map((f) => f.device_id)).toEqual(devices);
    expect(new Set(fences.map((f) => f.fence)).size).toBe(devices.length);
    if (mode === "upgrade") expect(fences[0]?.boot).toBe("old-boot");
    const file = await readFile(
      join(KERNEL_MIGRATIONS_DIR, "0267_remove_device_signing.sql"),
      "utf8",
    );
    await db.transaction().execute(async (tx) => {
      await sql`SET LOCAL search_path TO capybara, public`.execute(tx);
      await sql.raw(file).execute(tx);
    });
    expect(await readFences()).toEqual(fences);
  });

  if (mode === "upgrade") {
    it("owes active and previous stops without inventing acknowledgements", async () => {
      expect(
        (
          await sql`SELECT device_id, stop_owed_at IS NOT NULL AS owed,
        stop_owed_at='2025-01-01Z'::timestamptz AS original
        FROM capybara.device_host_services ORDER BY device_id`.execute(db)
        ).rows,
      ).toEqual([
        { device_id: "dev", owed: true, original: false },
        { device_id: "host-only", owed: true, original: true },
      ]);
      expect(
        (
          await sql`SELECT id,kill_tags,kill_acked_at FROM capybara.device_private_hosts ORDER BY id`.execute(
            db,
          )
        ).rows,
      ).toEqual([
        { id: "host", kill_tags: ["bg", "fg", "waiting"], kill_acked_at: null },
        { id: "prior", kill_tags: ["previous-tag"], kill_acked_at: null },
      ]);
      expect(
        (
          await sql`SELECT operation_id FROM capybara.sandbox_operation_intents
        WHERE state='revoked' AND outcome_unknown AND NOT revoke_acknowledged ORDER BY 1`.execute(
            db,
          )
        ).rows,
      ).toEqual(["bg", "fg", "file", "owed", "waiting"].map((operation_id) => ({ operation_id })));
      expect(
        (
          await sql`SELECT operation_id,state,revoke_acknowledged FROM capybara.sandbox_operation_intents
        WHERE device_id IN ('cloud','clean') ORDER BY 1`.execute(db)
        ).rows,
      ).toEqual([
        { operation_id: "done", state: "completed", revoke_acknowledged: false },
        { operation_id: "external", state: "dispatching", revoke_acknowledged: false },
        { operation_id: "settled", state: "revoked", revoke_acknowledged: true },
      ]);
      expect(
        (
          await sql`SELECT DISTINCT job_name FROM capybara.outbox WHERE org_id IS NOT NULL
        AND job_name IN ('device-private-host-revoke','sandbox-operation-revoke','device-host-services-stop')
        ORDER BY 1`.execute(db)
        ).rows,
      ).toEqual(
        ["device-host-services-stop", "device-private-host-revoke", "sandbox-operation-revoke"].map(
          (job_name) => ({ job_name }),
        ),
      );
    });
  }

  it("removes proof storage and starts with no authority", async () => {
    expect(
      (
        await sql`SELECT table_name,column_name FROM information_schema.columns
      WHERE table_schema='capybara' AND (table_name IN ('device_signed_ops','account_signing_keys')
        OR (table_name IN ('approvals','device_projects','device_private_hosts',
          'conversation_device_directories','device_delegations') AND column_name='signature')
        OR (table_name='device_delegations' AND column_name='statement')
        OR (table_name='devices' AND column_name='signed_ops_last_seq')
        OR (table_name='device_machines' AND column_name IN ('pinned_keys','keys_revision')))
    `.execute(db)
      ).rows,
    ).toEqual([]);
    for (const table of tables) {
      expect((await sql`SELECT FROM ${sql.id("capybara", table)}`.execute(db)).rows).toEqual([]);
    }
    expect(
      (
        await sql`SELECT FROM capybara.device_private_hosts WHERE revoked_at IS NULL
      UNION ALL SELECT FROM capybara.conversation_device_directories WHERE revoked_at IS NULL
      UNION ALL SELECT FROM capybara.device_projects WHERE confirmed_at IS NOT NULL
      UNION ALL SELECT FROM capybara.device_machines WHERE consent IS NOT NULL OR consent_revision IS NOT NULL
    `.execute(db)
      ).rows,
    ).toEqual([]);
  });

  if (mode === "upgrade")
    it("retains ordinary asks and task-grant evidence and their checks", async () => {
      expect(
        (
          await sql`SELECT job_id FROM capybara.outbox WHERE job_id IN ('legacy','stop')`.execute(
            db,
          )
        ).rows,
      ).toEqual([{ job_id: "stop" }]);
      expect((await sql`SELECT id,kind,status FROM capybara.approvals`.execute(db)).rows).toEqual([
        { id: "ordinary", kind: "tool", status: "pending" },
      ]);
      await expect(
        sql`UPDATE capybara.approvals SET kind='signature'`.execute(db),
      ).rejects.toMatchObject({ code: "23514" });
      expect(
        (
          await sql`SELECT source, review_event_seq FROM capybara.permission_call_grants`.execute(
            db,
          )
        ).rows,
      ).toEqual([{ source: "task-grant", review_event_seq: 42 }]);
      await expect(
        sql`UPDATE capybara.permission_call_grants SET review_event_seq=NULL`.execute(db),
      ).rejects.toMatchObject({ code: "23514" });
    });

  it("forces org policies, enforces target and work identity and preserves outstanding stops", async () => {
    const grant = (id: string, conversation: string | null, task: string | null, device = "dev") =>
      sql`INSERT INTO capybara.device_delegations
        (id,org_id,device_id,account_id,conversation_id,task_id,scope,decision,expires_at)
        VALUES (${id},'one',${device},'a',${conversation},${task},'{}','{}',now()+interval '1 hour')`.execute(
        db,
      );
    await expect(grant("both", "c", "task")).rejects.toMatchObject({ code: "23514" });
    await expect(grant("none", null, null)).rejects.toMatchObject({ code: "23514" });
    await expect(grant("other", "foreign", null)).rejects.toMatchObject({ code: "23503" });
    await expect(grant("wrong", "c", null, "other")).rejects.toMatchObject({ code: "23503" });
    await grant("delegation", "c", null);
    await expect(
      sql`UPDATE capybara.device_delegations SET expires_at = starts_at + interval '25 hours'`.execute(
        db,
      ),
    ).rejects.toMatchObject({ code: "23514" });
    await grant("automation", null, "task");
    await expect(grant("duplicate", "c", null)).rejects.toMatchObject({ code: "23505" });
    await expect(grant("duplicate", null, "task")).rejects.toMatchObject({ code: "23505" });
    await sql`
      INSERT INTO capybara.device_owner_consents
        (id,org_id,device_id,account_id,machine_id,epoch,kind,decision)
        SELECT 'owner','one','dev','a',id,'epoch','hostServices','{}' FROM capybara.device_machines WHERE device_id='dev';
      INSERT INTO capybara.device_person_modes
        (id,org_id,device_id,account_id,conversation_id,agent,mode,root,decision)
        VALUES ('person','one','dev','a','c','agy','yolo','/path','{}');
      INSERT INTO capybara.device_work_bindings
        (id,org_id,device_id,account_id,instance_id,task_id,service,placement_id,tree_id,required_scope,status)
        VALUES ('work','one','dev','a','instance','task','local-agents.agents','p','tree','{}','stopping');
      INSERT INTO capybara.device_work_dependencies
        (org_id,binding_id,authority_kind,authority_id,revision,required_scope)
        VALUES ('one','work','delegation','automation',1,'{}');
    `.execute(db);
    await expect(
      sql`UPDATE capybara.device_owner_consents SET kind='service',service='local-agents.agents'`.execute(
        db,
      ),
    ).rejects.toMatchObject({ code: "23514" });
    await expect(
      sql`UPDATE capybara.device_work_bindings SET tag='tag'`.execute(db),
    ).rejects.toMatchObject({ code: "23514" });
    expect(
      (
        await sql`SELECT c.relname FROM pg_class c JOIN pg_policy p ON p.polrelid=c.oid
      WHERE c.relnamespace='capybara'::regnamespace AND c.relrowsecurity AND c.relforcerowsecurity
        AND p.polname='org_scope' AND c.relname IN (${sql.join(tables)}) ORDER BY 1`.execute(db)
      ).rows,
    ).toEqual(tables.map((relname) => ({ relname })));
    for (const org of ["one", "two"]) {
      await db.transaction().execute(async (tx) => {
        await sql`SET LOCAL ROLE pg_read_all_data`.execute(tx);
        await sql`SELECT set_config('capybara.rls','enforce',true), set_config('capybara.scope','org',true),
          set_config('capybara.org_id',${org},true)`.execute(tx);
        for (const table of tables) {
          expect(
            (await sql`SELECT DISTINCT org_id FROM ${sql.id("capybara", table)}`.execute(tx)).rows,
          ).toEqual(org === "one" ? [{ org_id: "one" }] : []);
        }
      });
    }
    for (const table of tables) {
      await expect(
        db.transaction().execute(async (tx) => {
          await sql`SET LOCAL ROLE pg_write_all_data`.execute(tx);
          await sql`SELECT set_config('capybara.rls','enforce',true), set_config('capybara.scope','org',true),
          set_config('capybara.org_id','one',true)`.execute(tx);
          await sql`UPDATE ${sql.id("capybara", table)} SET org_id='two'`.execute(tx);
        }),
      ).rejects.toMatchObject({
        code: "42501",
        message: expect.stringContaining("row-level security"),
      });
    }
    await sql`DELETE FROM capybara.automations WHERE id='task'`.execute(db);
    expect(
      (await sql`SELECT FROM capybara.device_delegations WHERE id='automation'`.execute(db)).rows,
    ).toEqual([]);
    expect(
      (
        await sql`SELECT status,authority_id FROM capybara.device_work_bindings w
      JOIN capybara.device_work_dependencies d ON d.org_id=w.org_id AND d.binding_id=w.id`.execute(
          db,
        )
      ).rows,
    ).toEqual([{ status: "stopping", authority_id: "automation" }]);
  });
});
