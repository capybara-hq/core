import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { startTestPostgres, startTestRedis } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb } from "../../src/db/pool.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { KERNEL_MIGRATIONS_DIR } from "../../src/kernel.js";
import { Offboarding, type RunStopJobData } from "../../src/orgs/offboarding.js";
import { Waits } from "../../src/runtime/waits.js";
import { type BuiltKernel, buildKernelWithConfig, runConfig } from "../helpers/runs.js";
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
  INSERT INTO capybara.conversations (id,org_id,account_id,agent_id,kind,last_seq)
    SELECT id,'one','a','agent','chat',2 FROM unnest(ARRAY['sole','also-approval','also-question','also-child','child']) id;
  INSERT INTO capybara.runs (id,conversation_id,status,agent_version,trigger_account_id,waiting_since)
    SELECT id,id,'waiting',1,'a',now() FROM capybara.conversations WHERE kind='chat';
  INSERT INTO capybara.channel_connections (id,org_id,plugin,name,agent_id,created_by)
    VALUES ('channel','one','example','Test','agent','a');
  INSERT INTO capybara.channel_deliveries (conversation_id,connection_id,target)
    VALUES ('also-question','channel','{}');
  INSERT INTO capybara.subagent_dispatches
    (parent_run_id,parent_call_id,parent_conversation_id,step,child_conversation_id,child_run_id,budget_run_id,for_skill)
    VALUES ('also-child','fork','also-child',1,'child','child','also-child',true);
  INSERT INTO capybara.questions (id,org_id,conversation_id,run_id,call_id,spec,expires_at)
    VALUES ('question','one','also-question','also-question','q','{}',now()+interval '1 hour');
  INSERT INTO capybara.approvals
    (id,org_id,conversation_id,run_id,call_id,tool_key,spec_hash,requested_for,expires_at,kind)
    SELECT 'ask-'||id,'one',id,id,'host','Host','spec','a',now()+interval '1 hour','signature'
    FROM capybara.runs WHERE id IN ('sole','also-approval','also-question','also-child');
  INSERT INTO capybara.conversation_events (conversation_id,org_id,run_id,seq,idem_key,type,payload)
    SELECT run_id,org_id,run_id,1,'assistant:'||run_id||':3','assistant_message',
      '{"step":3,"content":[{"type":"tool_call","id":"host","name":"Host","input":{}},
        {"type":"tool_call","id":"later","name":"Read","input":{}}]}'::jsonb
    FROM capybara.approvals WHERE kind='signature'
    UNION ALL
    SELECT run_id,org_id,run_id,2,'approval_requested:'||id,'approval_requested',
      jsonb_build_object('approvalId',id,'callId',call_id,'toolKey',tool_key,'step',3,'signatureRequired',true,
        'requestedFor','a','approverRole',NULL,'expiresAt',expires_at)
    FROM capybara.approvals WHERE kind='signature';
  INSERT INTO capybara.outbox (queue,job_name,job_id,org_id,data,run_at)
    SELECT 'cap-kernel-maintenance','wait-timeout','wait-timeout-'||id,org_id,
      jsonb_build_object('kind','approval','id',id),expires_at FROM capybara.approvals WHERE kind='signature';
  INSERT INTO capybara.approvals
    (id,org_id,conversation_id,run_id,call_id,tool_key,spec_hash,requested_for,expires_at,kind,signature)
    VALUES ('ordinary','one','also-approval','also-approval','later','Read','spec','a',now(),'tool','{}');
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
  -- A replacement has its own plausible boot and credential. Neither proves the older stop.
  INSERT INTO capybara.device_machines (org_id,device_id,account_id,credential_hash,name,os,arch,revoked_at)
    VALUES ('two','other','b','prior','A','linux','arm64',now());
  UPDATE capybara.device_machines SET boot_id='new-boot' WHERE device_id IN ('other','host-only') AND revoked_at IS NULL;
  UPDATE capybara.device_machines SET boot_id='old-boot' WHERE device_id='dev';
  UPDATE capybara.device_machines SET revoked_at=now() WHERE device_id='tags-only';
  INSERT INTO capybara.device_host_services (org_id,device_id,extension,service,stop_owed_at)
    VALUES ('one','dev','local-agents','agents',NULL),
           ('one','host-only','local-agents','agents','2025-01-01Z');
  UPDATE capybara.device_host_services SET created_at='2025-01-01Z' WHERE device_id='host-only';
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
                 ('bg-sent','dev','backgroundStart','dispatching',false),
                 ('bg-stop','dev','backgroundStart','revoked',false),
                 ('file','dev','writeFile','started-or-unknown',false),
                 ('waiting','dev','exec','admitted',false),
                 ('owed','other','exec','revoked',false),
                 ('settled','clean','exec','revoked',true),
                 ('done','clean','exec','completed',false),
                 ('external','cloud','exec','dispatching',false))
      AS i(operation_id,device_id,method,state,acked)
    JOIN capybara.devices d ON i.device_id=d.id;
  INSERT INTO capybara.background_tasks
    (id,org_id,conversation_id,sandbox_conversation_id,device_id,run_id,call_id,trigger_account_id,
     description,command,output_path,working_root,deadline_at,retain_until,sandbox_created_at,launch_state,
     operation_id,input_digest,run_execution_id,task_tag,instance_id,instance_provider,instance_provider_version,
     instance_generation,profile_revision,ceiling_revision,execution_ref,cancel_requested_at)
    SELECT id,'one','c','c','dev','run',id,'a','Task','true','/workspace/out','/workspace',
      now(),now(),now(),state,id,'input','execution',id,'dev','provider','1','1',1,'1',
      CASE WHEN state <> 'dispatched' THEN '{}'::jsonb END,
      CASE WHEN state='cancel-pending' THEN '2025-01-01Z'::timestamptz END
    FROM (VALUES ('bg','acknowledged'),('bg-sent','dispatched'),('bg-stop','cancel-pending')) t(id,state);
  UPDATE capybara.device_machines SET consent='{}', consent_revision=1, pinned_keys='[]';
`;

describe.each(["upgrade", "fresh"])("0268 %s", (mode) => {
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
    await migrateThrough(pg.url, "0268");
    if (mode === "fresh") await seed.execute(db);
  });
  afterAll(async () => {
    await db?.destroy();
    await pg?.stop();
  });

  async function repeatMigration() {
    const file = await readFile(
      join(KERNEL_MIGRATIONS_DIR, "0268_remove_device_signing.sql"),
      "utf8",
    );
    await db.transaction().execute(async (tx) => {
      await sql`SET LOCAL search_path TO capybara, public`.execute(tx);
      await sql.raw(file).execute(tx);
    });
  }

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
    if (mode === "upgrade") {
      for (const device of ["other", "host-only"])
        expect(fences.find((row) => row.device_id === device)?.boot).toBeNull();
    }
    await repeatMigration();
    expect(await readFences()).toEqual(fences);
  });

  if (mode === "upgrade") {
    it("preserves prior background cancellations and marks other launches cancel-pending", async () => {
      expect(
        (
          await sql`SELECT operation_id,launch_state,cancel_requested_at='2025-01-01Z' AS original
        FROM capybara.background_tasks ORDER BY operation_id`.execute(db)
        ).rows,
      ).toEqual(
        ["bg", "bg-sent", "bg-stop"].map((operation_id) => ({
          operation_id,
          launch_state: "cancel-pending",
          original: operation_id === "bg-stop",
        })),
      );
    });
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
        {
          id: "host",
          kill_tags: ["bg", "bg-sent", "bg-stop", "fg", "waiting"],
          kill_acked_at: null,
        },
        { id: "prior", kill_tags: ["previous-tag"], kill_acked_at: null },
      ]);
      expect(
        (
          await sql`SELECT operation_id FROM capybara.sandbox_operation_intents
        WHERE state='revoked' AND outcome_unknown AND NOT revoke_acknowledged ORDER BY 1`.execute(
            db,
          )
        ).rows,
      ).toEqual(
        ["bg", "bg-sent", "bg-stop", "fg", "file", "owed", "waiting"].map((operation_id) => ({
          operation_id,
        })),
      );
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

  if (mode === "upgrade")
    describe("retired waits", () => {
      let redis: Awaited<ReturnType<typeof startTestRedis>>;
      let kernel: BuiltKernel;
      beforeAll(async () => {
        redis = await startTestRedis();
        kernel = await buildKernelWithConfig(
          runConfig({ pg: pg.url, redis: redis.url }, { roles: ["api"], extensions: [] }),
        );
      });
      afterAll(async () => {
        await kernel?.close();
        await redis?.stop();
      });
      it("cancels only the obsolete call when another wait is pending", async () => {
        expect(
          (
            await sql`SELECT run_id,payload->>'callId' AS call_id FROM capybara.conversation_events
        WHERE type='tool_result' AND run_id LIKE 'also-%' AND payload->>'isError'='true' ORDER BY run_id`.execute(
              db,
            )
          ).rows,
        ).toEqual(
          ["also-approval", "also-child", "also-question"].map((run_id) => ({
            run_id,
            call_id: "host",
          })),
        );
        expect(
          (
            await sql`SELECT job_id FROM capybara.outbox WHERE queue='cap-kernel-channels'
          AND job_name='deliver' AND org_id='one'`.execute(db)
          ).rows,
        ).toEqual([{ job_id: "deliver-also-question-4" }]);
        expect(
          (await sql`SELECT status FROM capybara.questions WHERE id='question'`.execute(db)).rows,
        ).toEqual([{ status: "pending" }]);
        expect(
          (
            await sql`SELECT count(*)::int AS n FROM capybara.conversation_events
        WHERE type='approval_decided' AND payload->>'decision'='cancelled'`.execute(db)
          ).rows,
        ).toEqual([{ n: 4 }]);
      });
      it("delivers the sole wait's terminal stop once even with late timeout delivery", async () => {
        const jobs = await sql<{
          org_id: string;
          job_id: string;
          data: RunStopJobData;
        }>`SELECT org_id,job_id,data FROM capybara.outbox
        WHERE job_name='run-stop' AND queue='cap-kernel-maintenance'`.execute(db);
        expect(jobs.rows).toEqual([
          {
            org_id: "one",
            job_id: "run-stop-sole",
            data: { conversationId: "sole", runId: "sole" },
          },
        ]);
        const [job] = jobs.rows;
        if (!job) throw new Error("missing stop");
        await withOrgScope(job.org_id, async () => {
          const timeout = () => kernel.app.get(Waits).expire("approval", "ask-sole");
          await timeout();
          await kernel.app.get(Offboarding).stopRun(job.data);
          await timeout();
          await kernel.app.get(Offboarding).stopRun(job.data);
        });
        expect(
          (
            await sql`SELECT id,status FROM capybara.runs WHERE id='sole' OR id LIKE 'also-%' ORDER BY id`.execute(
              db,
            )
          ).rows,
        ).toEqual(
          ["also-approval", "also-child", "also-question", "sole"].map((id) => ({
            id,
            status: id === "sole" ? "aborted" : "waiting",
          })),
        );
        expect(
          (
            await sql`SELECT idem_key FROM capybara.conversation_events WHERE run_id='sole' AND seq>2 ORDER BY seq`.execute(
              db,
            )
          ).rows,
        ).toEqual(
          [
            "approval_decided:ask-sole",
            "tool_result:sole:host",
            "tool_result:sole:later",
            "run_aborted:sole",
          ].map((idem_key) => ({ idem_key })),
        );
        expect(
          (
            await sql`SELECT FROM capybara.outbox WHERE job_name='run' AND data->>'runId'='sole'`.execute(
              db,
            )
          ).rows,
        ).toEqual([]);
      });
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
    await sql`INSERT INTO capybara.device_host_services (org_id,device_id,extension,service)
      VALUES ('one','dev','new','after-upgrade')`.execute(db);
    await repeatMigration();
    expect(
      (
        await sql`SELECT id FROM capybara.device_delegations WHERE revoked_at IS NULL ORDER BY id`.execute(
          db,
        )
      ).rows,
    ).toEqual([{ id: "automation" }, { id: "delegation" }]);
    expect(
      (
        await sql`SELECT stop_owed_at FROM capybara.device_host_services WHERE service='after-upgrade'`.execute(
          db,
        )
      ).rows,
    ).toEqual([{ stop_owed_at: null }]);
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
