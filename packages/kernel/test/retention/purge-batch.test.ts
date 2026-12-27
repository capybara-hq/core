import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { Queue } from "bullmq";
import { Redis } from "ioredis";
import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { type KernelSchemaDb, kernelDb } from "../../src/db/kernel-schema.js";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import { OutboxService } from "../../src/infra/outbox/outbox.service.js";
import { KERNEL_MIGRATIONS_DIR } from "../../src/kernel.js";
import {
  lockPurgeRoot,
  PURGE_BATCH_SIZE,
  prepareConversationBatch,
  purgeConversationBatch,
} from "../../src/retention/purge-batch.js";
import { RetentionReportObligations } from "../../src/retention/report-obligations.js";
import {
  USAGE_REPORT_JOB,
  USAGE_REPORT_QUEUE,
  usageReportJobId,
} from "../../src/runtime/usage-report-jobs.js";
import { truncateTables } from "../helpers/db.js";
import { ceilingWritesOver, handlesFor } from "../helpers/identity.js";

let pg: TestContainer;
let rd: TestContainer;
let raw: ReturnType<typeof createDb>;
let db: KernelSchemaDb;
let redis: Redis;
let queue: Queue;
let reports: RetentionReportObligations;
const target = { orgId: "retention-org", conversationId: "retention-root" };

beforeAll(async () => {
  [pg, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
  await migrate(pg.url, { schema: "capybara", dir: KERNEL_MIGRATIONS_DIR });
  raw = createDb(pg.url, 4);
  db = kernelDb(raw);
  redis = new Redis(rd.url);
  queue = new Queue(USAGE_REPORT_QUEUE, { connection: redis });
  reports = new RetentionReportObligations(handlesFor(db).db, queue);
});
afterAll(async () => {
  await queue?.close();
  redis?.disconnect();
  await raw?.destroy();
  await Promise.all([pg?.stop(), rd?.stop()]);
});

beforeEach(async () => {
  await truncateTables(
    raw,
    "capybara.accounts, capybara.orgs, capybara.outbox, capybara.sandbox_operation_intents, capybara.device_host_decisions, capybara.data_erasure_requests, capybara.audit_events",
  );
  await queue.obliterate();
  await sql`INSERT INTO capybara.accounts (id,display_name) VALUES ('owner','Owner')`.execute(raw);
  await sql`INSERT INTO capybara.orgs (id,slug,name,created_by)
    VALUES (${target.orgId},'retention','Retention','owner'), ('other-org','other','Other','owner')`.execute(
    raw,
  );
  await sql`INSERT INTO capybara.agents (id,org_id,owner_account_id,visibility,current_version)
    VALUES ('root-agent',${target.orgId},'owner','org',1), ('other-agent','other-org','owner','org',1)`.execute(
    raw,
  );
  await sql`INSERT INTO capybara.conversations (id,org_id,account_id,agent_id,deleted_at)
    VALUES (${target.conversationId},${target.orgId},'owner','root-agent',now()-interval '40 days'),
      ('other-root','other-org','owner','other-agent',null)`.execute(raw);
});

function inPurgeTransaction<T>(fn: (tx: KernelSchemaDb, outbox: OutboxService) => Promise<T>) {
  const h = handlesFor(raw);
  const outbox = new OutboxService(h.txHost, h.db, async () => {});
  return h.txHost.run(() => fn(h.db.db, outbox));
}

async function batch(erasureEnabled = false) {
  const prepared = await prepareConversationBatch(db, target, reports);
  return inPurgeTransaction(async (tx, outbox) => {
    const root = await lockPurgeRoot(tx, ceilingWritesOver(handlesFor(raw)), target);
    if (!root) return "done";
    return purgeConversationBatch(tx, root, prepared, outbox, erasureEnabled);
  });
}

it("purges a conversation tree in slices and preserves reusable file blobs and settled totals", async () => {
  await sql`INSERT INTO capybara.conversations
    (id,org_id,account_id,agent_id,kind,parent_conversation_id,deleted_at)
    VALUES ('leaf',${target.orgId},'owner','root-agent','subagent',${target.conversationId},
      now()-interval '40 days')`.execute(raw);
  await sql`INSERT INTO capybara.conversation_events (conversation_id,org_id,seq,type,payload,created_at)
    SELECT 'leaf',${target.orgId},seq,
      CASE WHEN seq = 3 THEN 'usage' ELSE 'user_message' END,'{}',now()-interval '40 days'
    FROM generate_series(1,${PURGE_BATCH_SIZE + 1}) seq`.execute(raw);
  await sql`INSERT INTO capybara.conversation_events (conversation_id,org_id,seq,type,payload)
    VALUES ('other-root','other-org',1,'user_message','{}')`.execute(raw);
  await sql`INSERT INTO capybara.runs (id,conversation_id,agent_version,trigger_account_id,status)
    VALUES ('leaf-run','leaf',1,'owner','completed')`.execute(raw);
  await sql`INSERT INTO capybara.blobs (id,org_id,size,object_key,status)
    VALUES ('blob',${target.orgId},1,'blobs/blob','ready')`.execute(raw);
  await sql`INSERT INTO capybara.files
    (id,org_id,account_id,blob_id,name,content_type,size,origin,status,source_conversation_id)
    VALUES ('file',${target.orgId},'owner','blob','File','text/plain',1,'upload','ready','leaf')`.execute(
    raw,
  );
  await sql`INSERT INTO capybara.conversation_files (conversation_id,file_id,org_id,role)
    VALUES ('leaf','file',${target.orgId},'attached')`.execute(raw);
  await sql`INSERT INTO capybara.file_shares
    (id,org_id,code,conversation_id,file_id,source_file_id,created_by,audience,name,content_type,size,blob_id,revoked_at)
    VALUES (gen_random_uuid(),${target.orgId},'share','leaf','file','file','owner','internal',
      'File','text/plain',1,'blob',now())`.execute(raw);
  await sql`INSERT INTO capybara.model_budget_org_usage (org_id,period_start,bucket,tokens,amount,shard)
    VALUES (${target.orgId},'2026-10-01','unpriced',123,0,0)`.execute(raw);

  expect(await batch()).toBe("more");
  expect(
    await db
      .selectFrom("conversation_events")
      .select("seq")
      .where("conversation_id", "=", "leaf")
      .execute(),
  ).toEqual([{ seq: String(PURGE_BATCH_SIZE + 1) }]);
  for (let pass = 0; pass < 6; pass++) expect(await batch()).toBe("more");
  expect(await batch()).toBe("done");
  expect(await batch()).toBe("done");

  expect(await db.selectFrom("conversations").select("id").execute()).toEqual([
    { id: "other-root" },
  ]);
  expect(await db.selectFrom("conversation_events").select("conversation_id").execute()).toEqual([
    { conversation_id: "other-root" },
  ]);
  expect(await db.selectFrom("file_shares").select("id").execute()).toEqual([]);
  expect(await db.selectFrom("conversation_files").select("file_id").execute()).toEqual([]);
  expect(
    await db.selectFrom("files").select(["blob_id", "source_conversation_id"]).execute(),
  ).toEqual([{ blob_id: "blob", source_conversation_id: null }]);
  expect(await db.selectFrom("model_budget_org_usage").select("tokens").execute()).toEqual([
    { tokens: "123" },
  ]);
  expect(
    await db
      .selectFrom("retention_coverage")
      .select(["usage_incomplete_since", "runs_incomplete_since"])
      .executeTakeFirst(),
  ).toEqual({ usage_incomplete_since: expect.any(Date), runs_incomplete_since: expect.any(Date) });
});

it("keeps detail while the usage delivery is owed by Postgres or queued in Redis", async () => {
  await sql`INSERT INTO capybara.conversation_events (conversation_id,org_id,seq,type,payload)
    VALUES (${target.conversationId},${target.orgId},1,'usage','{}')`.execute(raw);
  const jobId = usageReportJobId(target.conversationId, 1);
  await sql`INSERT INTO capybara.outbox (org_id,queue,job_name,job_id,data)
    VALUES (${target.orgId},${USAGE_REPORT_QUEUE},${USAGE_REPORT_JOB},${jobId},'{}')`.execute(raw);
  expect(await batch()).toBe("blocked");

  // A relay puts it on the queue before dropping the outbox row.
  const job = await queue.add(
    USAGE_REPORT_JOB,
    { conversationId: target.conversationId, seq: 1 },
    { jobId },
  );
  await db.deleteFrom("outbox").where("job_id", "=", jobId).execute();
  expect(await batch()).toBe("blocked");
  expect(await db.selectFrom("conversation_events").select("seq").execute()).toEqual([
    { seq: "1" },
  ]);

  await job.remove();
  expect(await batch()).toBe("more");
  expect(await batch()).toBe("done");
});

it("removes grants before their approval and waits for existing attachment cleanup", async () => {
  await sql`INSERT INTO capybara.runs (id,conversation_id,agent_version,trigger_account_id,status)
    VALUES ('owner-run',${target.conversationId},1,'owner','completed')`.execute(raw);
  await sql`INSERT INTO capybara.devices (id,org_id,owner_kind,owner_account_id)
    VALUES ('device',${target.orgId},'personal','owner')`.execute(raw);
  await sql`INSERT INTO capybara.approvals
    (id,org_id,conversation_id,run_id,call_id,tool_key,requested_for,status,expires_at,spec_hash)
    VALUES ('approval',${target.orgId},${target.conversationId},'owner-run','call','Bash',
      'owner','approved',now(),'spec')`.execute(raw);
  await sql`INSERT INTO capybara.permission_call_grants
    (id,org_id,root_conversation_id,conversation_id,device_id,account_id,run_id,call_id,tool_key,
      spec_hash,call_input_hash,resolved_input_hash,profile,profile_revision,scope_revision,
      authority_revision,binding_hash,expansion,expansion_hash,candidate_hash,scope_kind,source,
      approval_id,decided_by)
    VALUES (gen_random_uuid(),${target.orgId},${target.conversationId},${target.conversationId},
      'device','owner','owner-run','call','Bash','spec','input','resolved','request-approval',
      1,'scope','authority','binding','{}','expansion','candidate','directories-and-hosts',
      'human','approval','owner')`.execute(raw);
  await sql`INSERT INTO capybara.attachments
    (id,org_id,conversation_id,account_id,name,content_type,size,object_key,status,purpose)
    VALUES ('attachment',${target.orgId},${target.conversationId},'owner','Attachment','image/png',
      1,'attachments/read','ready','read')`.execute(raw);

  expect(await batch()).toBe("blocked");
  expect(await db.selectFrom("permission_call_grants").select("approval_id").execute()).toEqual([
    { approval_id: "approval" },
  ]);

  // The attachment sweep has confirmed byte removal and removes its own record.
  await db.deleteFrom("attachments").where("id", "=", "attachment").execute();
  expect(await batch()).toBe("more");
  expect(await db.selectFrom("permission_call_grants").select("id").execute()).toEqual([]);
  expect(await db.selectFrom("approvals").select("id").execute()).toEqual([{ id: "approval" }]);
  expect(await batch()).toBe("more");
  expect(await batch()).toBe("more");
  expect(await batch()).toBe("done");
  expect(await db.selectFrom("approvals").select("id").execute()).toEqual([]);
});

it("removes event detail under an enforced tenant policy", async () => {
  const rollback = new Error("restore the enforcement fixture");
  await sql`INSERT INTO capybara.conversation_events (conversation_id,org_id,seq,type,payload)
      VALUES (${target.conversationId},${target.orgId},1,'user_message','{}'),
        ('other-root','other-org',1,'user_message','{}')`.execute(raw);
  const prepared = await prepareConversationBatch(db, target, reports);
  await expect(
    inPurgeTransaction(async (tx, outbox) => {
      await sql`CREATE ROLE event_purge_fixture NOSUPERUSER NOBYPASSRLS`.execute(tx);
      await sql`GRANT USAGE ON SCHEMA capybara TO event_purge_fixture`.execute(tx);
      await sql`GRANT SELECT, UPDATE, DELETE ON ALL TABLES IN SCHEMA capybara TO event_purge_fixture`.execute(
        tx,
      );
      await sql`ALTER TABLE capybara.conversation_events ENABLE ROW LEVEL SECURITY`.execute(tx);
      await sql`ALTER TABLE capybara.conversation_events FORCE ROW LEVEL SECURITY`.execute(tx);
      await sql`SET LOCAL ROLE event_purge_fixture`.execute(tx);
      await sql`SELECT set_config('capybara.rls','enforce',true),
      set_config('capybara.scope','org',true),set_config('capybara.org_id',${target.orgId},true)`.execute(
        tx,
      );

      expect(
        await tx.selectFrom("conversation_events").select("conversation_id").execute(),
      ).toEqual([{ conversation_id: target.conversationId }]);
      const root = await lockPurgeRoot(tx, ceilingWritesOver(handlesFor(raw)), target);
      if (!root) throw new Error("Missing root");
      expect(await purgeConversationBatch(tx, root, prepared, outbox)).toBe("more");
      expect(
        await tx.selectFrom("conversation_events").select("conversation_id").execute(),
      ).toEqual([]);
      await sql`RESET ROLE`.execute(tx);
      expect(
        await tx.selectFrom("conversation_events").select("conversation_id").execute(),
      ).toEqual([{ conversation_id: "other-root" }]);
      throw rollback;
    }),
  ).rejects.toBe(rollback);
});

it("can append to another conversation in the org while a purge batch holds its locks", async () => {
  await sql`INSERT INTO capybara.conversations (id,org_id,account_id,agent_id)
    VALUES ('live',${target.orgId},'owner','root-agent')`.execute(raw);
  await sql`INSERT INTO capybara.conversation_events (conversation_id,org_id,seq,type,payload)
    SELECT ${target.conversationId},${target.orgId},seq,'user_message','{}'
    FROM generate_series(1,10000) seq`.execute(raw);
  const prepared = await prepareConversationBatch(db, target, reports);

  await inPurgeTransaction(async (purge, outbox) => {
    const root = await lockPurgeRoot(purge, ceilingWritesOver(handlesFor(raw)), target);
    if (!root) throw new Error("Missing root");
    expect(await purgeConversationBatch(purge, root, prepared, outbox)).toBe("more");
    await db.transaction().execute(async (writer) => {
      await sql`SET LOCAL lock_timeout = '500ms'`.execute(writer);
      await writer
        .updateTable("conversations")
        .set({ last_seq: 1 })
        .where("id", "=", "live")
        .execute();
      await sql`INSERT INTO capybara.conversation_events (conversation_id,org_id,seq,type,payload)
        VALUES ('live',${target.orgId},1,'user_message','{}')`.execute(writer);
    });
  });
  const count = await db
    .selectFrom("conversation_events")
    .select((eb) => eb.fn.countAll().as("n"))
    .where("conversation_id", "=", target.conversationId)
    .executeTakeFirstOrThrow();
  expect(Number(count.n)).toBe(10000 - PURGE_BATCH_SIZE);
  expect(
    await db
      .selectFrom("conversation_events")
      .select("seq")
      .where("conversation_id", "=", "live")
      .execute(),
  ).toEqual([{ seq: "1" }]);
});

it("detaches pending skill change requests in slices before deleting their source", async () => {
  await sql`INSERT INTO capybara.skill_change_requests
    (id,org_id,agent_id,proposed_version,object_prefix,requested_by_account,requested_in_conversation)
    SELECT 'request-' || n,${target.orgId},'root-agent',
      jsonb_build_object('manifest',jsonb_build_object('name','skill-' || n)),
      'draft-' || n,'owner',${target.conversationId}
    FROM generate_series(1,${PURGE_BATCH_SIZE + 1}) n`.execute(raw);

  expect(await batch()).toBe("more");
  expect(
    await db
      .selectFrom("skill_change_requests")
      .select("id")
      .where("requested_in_conversation", "=", target.conversationId)
      .execute(),
  ).toHaveLength(1);
  expect(await batch()).toBe("more");
  expect(await batch()).toBe("done");
  const requests = await db
    .selectFrom("skill_change_requests")
    .select(["status", "requested_in_conversation"])
    .execute();
  expect(requests).toHaveLength(PURGE_BATCH_SIZE + 1);
  expect(
    requests.every((row) => row.status === "pending" && row.requested_in_conversation === null),
  ).toBe(true);
});

it("preserves a lost background task until its provider cancellation settles", async () => {
  await sql`INSERT INTO capybara.background_tasks
    (id,org_id,conversation_id,sandbox_conversation_id,run_id,call_id,trigger_account_id,
      description,command,output_path,status,deadline_at,launch_state,operation_id,
      working_root,retain_until,input_digest,run_execution_id,task_tag,instance_id,
      instance_provider,instance_provider_version,instance_generation,profile_revision,ceiling_revision)
    VALUES ('task',${target.orgId},${target.conversationId},${target.conversationId},
      'run','call','owner','Example','example','/tmp/output','lost',now(),'cancel-pending','op',
      '/tmp',now(),'digest','execution','tag','instance','provider','v1','1',1,'ceiling')`.execute(
    raw,
  );

  expect(await batch()).toBe("blocked");
  expect(await db.selectFrom("background_tasks").select("launch_state").execute()).toEqual([
    { launch_state: "cancel-pending" },
  ]);
  await db
    .updateTable("background_tasks")
    .set({ launch_state: "terminal" })
    .where("id", "=", "task")
    .execute();
  expect(await batch()).toBe("more");
  expect(await batch()).toBe("done");
});

it.each(["exec", "background", "legacy"] as const)(
  "keeps an unacknowledged %s revocation past retention",
  async (kind) => {
    const method = kind === "legacy" ? "exec" : kind;
    await sql`INSERT INTO capybara.sandbox_operation_intents
 (operation_id,org_id,account_id,device_id,root_conversation_id,conversation_id,ordinal,method,input_hash,input,epochs,provider,provider_version,
 deadline,retain_until,state,execution_id,outcome_unknown,tag,rules,instance_id,instance_created_at,legacy,legacy_method)
 VALUES ('retained',${target.orgId},'owner','device',${target.conversationId},${target.conversationId},0,${method},'hash','{}','{}','test','1',
 now()-interval '50 days',now()-interval '49 days','revoked','exec',true,'11111111-2222-7333-8444-555555555555','{}','instance',now(),${kind === "legacy"},${kind === "legacy" ? "exec" : null})`.execute(
      raw,
    );
    expect(await batch()).toBe("blocked");
    expect(
      await db
        .selectFrom("sandbox_operation_intents")
        .select("operation_id")
        .where("org_id", "=", target.orgId)
        .execute(),
    ).toEqual([{ operation_id: "retained" }]);
    // The host worker still needs the settled intent to verify each tag before recording its receipt.
    await db
      .insertInto("devices")
      .values({
        id: "device",
        org_id: target.orgId,
        owner_kind: "personal",
        owner_account_id: "owner",
        name: "Device",
        provider: "test",
      })
      .execute();
    await db
      .insertInto("device_private_hosts")
      .values({
        id: "host",
        org_id: target.orgId,
        device_id: "device",
        host: "db.test:5432",
        granted_by: "owner",
        revoked_at: new Date(),
        kill_tags: [kind === "legacy" ? "retained" : "11111111-2222-7333-8444-555555555555"],
      })
      .execute();
    await db
      .updateTable("sandbox_operation_intents")
      .set({ revoke_acknowledged: true })
      .where("org_id", "=", target.orgId)
      .where("operation_id", "=", "retained")
      .execute();
    expect(await batch()).toBe("blocked");
    await db
      .updateTable("device_private_hosts")
      .set({ kill_acked_at: new Date() })
      .where("org_id", "=", target.orgId)
      .where("id", "=", "host")
      .execute();
    expect(await batch()).toBe("more");
  },
);

it("blocks a late foreign launch before the conversation cascade", async () => {
  await sql`INSERT INTO capybara.device_local_launches
    (org_id,conversation_id,account_id,device_id,machine_id,epoch,instance_id,service,digest,
     placement_id,tree_id,binding_id,mode_id,mode_revision,host_consent_id,host_consent_revision,
     service_consent_id,service_consent_revision,death_reported,stop_acknowledged)
    VALUES (${target.orgId},${target.conversationId},'other','device',gen_random_uuid(),'epoch',
      'instance','local-agents.agents','digest','placement','tree','binding','mode',1,'host',1,'service',1,true,true)`.execute(
    raw,
  );
  expect(await batch(true)).toBe("blocked");
  const repaired = await db
    .updateTable("device_local_launches")
    .set({ account_id: "owner" })
    .where("org_id", "=", target.orgId)
    .where("conversation_id", "=", target.conversationId)
    .executeTakeFirst();
  expect(repaired.numUpdatedRows).toBe(1n);
  expect(await batch(true)).toBe("done");
  expect(await db.selectFrom("device_local_launches").select("account_id").execute()).toEqual([]);
});

it("closes pending consent but holds approved starts until dispatch or expiry", async () => {
  await sql`INSERT INTO capybara.device_host_decisions
    (id,org_id,device_id,account_id,conversation_id,kind,turn_id,scope,expires_at)
    VALUES ('start',${target.orgId},'device','owner',${target.conversationId},'start','turn','{}',now()+interval '1 hour'),
    ('pending',${target.orgId},'device','owner',${target.conversationId},'request','pending','{}',now()+interval '1 hour'),
    ('device-only',${target.orgId},'device','owner',NULL,'start',NULL,'{}',now()),
    ('other','other-org','device','owner',${target.conversationId},'start','turn','{}',now())`.execute(
    raw,
  );
  await sql`UPDATE capybara.device_host_decisions SET closed_at=now(), decision='{"allow":true}'
    WHERE id='start'`.execute(raw);
  expect(await batch()).toBe("blocked");
  expect(
    await db
      .selectFrom("device_host_decisions")
      .select("closed_at")
      .where("id", "=", "pending")
      .executeTakeFirst(),
  ).toEqual({ closed_at: expect.any(Date) });
  await sql`UPDATE capybara.device_host_decisions SET dispatched_at=now() WHERE id='start'`.execute(
    raw,
  );
  expect(await batch()).toBe("more");
  expect(await batch()).toBe("done");
  expect(await db.selectFrom("device_host_decisions").select("id").orderBy("id").execute()).toEqual(
    [{ id: "device-only" }, { id: "other" }],
  );
});

it("keeps delivery fences through the final event slice and batches settled decisions", async () => {
  await sql`INSERT INTO capybara.device_host_decisions
    (id,org_id,device_id,account_id,conversation_id,kind,turn_id,scope,decision,closed_at,dispatched_at)
    SELECT n::text,${target.orgId},'device','owner',${target.conversationId},'message',n::text,'{}',
      jsonb_build_object('outcome',CASE WHEN n%2=0 THEN 'accepted' ELSE 'uncertain' END),now(),now()
    FROM generate_series(1,${PURGE_BATCH_SIZE + 1}) n`.execute(raw);
  await sql`INSERT INTO capybara.conversation_events (conversation_id,org_id,seq,type,payload)
    VALUES (${target.conversationId},${target.orgId},1,'external_user_message','{"messageId":"1"}')`.execute(
    raw,
  );
  const decisions = () =>
    db
      .selectFrom("device_host_decisions")
      .select("id")
      .where("org_id", "=", target.orgId)
      .execute();
  expect(await batch()).toBe("more");
  expect(await decisions()).toHaveLength(PURGE_BATCH_SIZE + 1);
  expect(await batch()).toBe("more");
  expect(await decisions()).toHaveLength(1);
  expect(await batch()).toBe("more");
  expect(await batch()).toBe("done");
  expect(await decisions()).toEqual([]);
});

it("retains closed decisions through the tree stop and expires abandoned consent", async () => {
  await sql`INSERT INTO capybara.devices (id,org_id,owner_kind,owner_account_id,name,provider)
    VALUES ('device',${target.orgId},'personal','owner','Device','test')`.execute(raw);
  await sql`INSERT INTO capybara.device_work_bindings
    (id,org_id,device_id,account_id,instance_id,conversation_id,service,placement_id,tree_id,required_scope,status,machine_id,epoch)
    VALUES ('binding',${target.orgId},'device','owner','instance',${target.conversationId},'local-agents.agents','p','tree','{}','stopping',gen_random_uuid(),'test')`.execute(
    raw,
  );
  await sql`INSERT INTO capybara.device_host_decisions
    (id,org_id,device_id,account_id,conversation_id,kind,scope,closed_at,expires_at)
    VALUES ('request',${target.orgId},'device','owner',${target.conversationId},'request','{}',now(),NULL),
      ('expired',${target.orgId},'device','owner',${target.conversationId},'start','{}',NULL,now()-interval '1 hour')`.execute(
    raw,
  );
  expect(await batch()).toBe("blocked");
  await sql`UPDATE capybara.device_work_bindings SET status='stopped', stopped_at=now() WHERE id='binding'`.execute(
    raw,
  );
  expect(await batch()).toBe("more");
  expect(await batch()).toBe("done");
  expect(await db.selectFrom("device_host_decisions").select("id").execute()).toEqual([]);
});

it.each(["account", "org"] as const)(
  "discards unresolved work only for verified terminal %s erasure",
  async (kind) => {
    const orgId = target.orgId;
    const conversationId = target.conversationId;
    await sql`INSERT INTO capybara.devices(id,org_id,owner_kind,owner_account_id,name,provider)
    VALUES ('device',${orgId},'personal','owner','Device','test')`.execute(raw);
    await sql`UPDATE capybara.conversations SET device_id='device' WHERE id=${conversationId}`.execute(
      raw,
    );
    await sql`INSERT INTO capybara.device_work_bindings
    (id,org_id,device_id,account_id,instance_id,conversation_id,service,placement_id,tree_id,required_scope,status,machine_id,epoch)
    VALUES ('tree-work',${orgId},'device','owner','instance',${conversationId},'local-agents.agents','p','tree','{}','running',gen_random_uuid(),'epoch')`.execute(
      raw,
    );
    await sql`INSERT INTO capybara.sandbox_operation_intents
    (operation_id,org_id,account_id,device_id,root_conversation_id,conversation_id,ordinal,method,input_hash,input,epochs,provider,provider_version,
      deadline,retain_until,state,execution_id,outcome_unknown,tag,rules,instance_id,instance_created_at)
    VALUES ('pending',${orgId},'owner','device',${conversationId},${conversationId},0,'exec','hash','{}','{}','test','1',
      now(),now(),'revoked','execution',true,'11111111-2222-7333-8444-555555555555','{}','instance',now())`.execute(
      raw,
    );
    await sql`INSERT INTO capybara.background_tasks
    (id,org_id,device_id,conversation_id,sandbox_conversation_id,run_id,call_id,trigger_account_id,
      description,command,output_path,status,deadline_at,launch_state,operation_id,
      working_root,retain_until,input_digest,run_execution_id,task_tag,instance_id,
      instance_provider,instance_provider_version,instance_generation,profile_revision,ceiling_revision)
    VALUES ('task',${orgId},'device',${conversationId},${conversationId},
      'run','call','owner','Example','example','/tmp/output','lost',now(),'cancel-pending','op',
      '/tmp',now(),'digest','execution','tag','instance','provider','v1','1',1,'ceiling')`.execute(
      raw,
    );
    await sql`INSERT INTO capybara.device_private_hosts(id,org_id,device_id,host,granted_by,revoked_at,kill_tags)
    VALUES ('host',${orgId},'device','db.test:5432','owner',now(),ARRAY['11111111-2222-7333-8444-555555555555'])`.execute(
      raw,
    );
    expect(await batch()).toBe("blocked");
    if (kind === "account")
      await sql`UPDATE capybara.accounts SET status='disabled',erasure_requested=true WHERE id='owner'`.execute(
        raw,
      );
    else
      await sql`UPDATE capybara.orgs SET deleted_at=now()-interval '40 days' WHERE id=${orgId}`.execute(
        raw,
      );
    const receipt = await db
      .insertInto("data_erasure_requests")
      .values({
        kind,
        org_id: kind === "org" ? orgId : null,
        target_id: kind === "org" ? orgId : "owner",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    expect(await batch(true)).toBe("blocked");
    await db
      .updateTable("data_erasure_requests")
      .set({ stage: kind === "org" ? "roots" : "account-orgs" })
      .where("id", "=", receipt.id)
      .execute();
    expect(await batch()).toBe("blocked");
    // A receipt for this conversation cannot relinquish a different owner's command.
    await sql`UPDATE capybara.sandbox_operation_intents SET account_id='someone-else' WHERE operation_id='pending'`.execute(
      raw,
    );
    expect(await batch(true)).toBe("more");
    expect(await batch(true)).toBe("blocked");
    expect(
      await db
        .selectFrom("sandbox_operation_intents")
        .select("operation_id")
        .where("operation_id", "=", "pending")
        .execute(),
    ).toHaveLength(1);
    await sql`UPDATE capybara.sandbox_operation_intents SET account_id='owner' WHERE operation_id='pending'`.execute(
      raw,
    );
    expect(await batch(true)).toBe("more");
    expect(await batch(true)).toBe("done");
    expect(
      await db
        .selectFrom("device_work_bindings")
        .select("status")
        .where("id", "=", "tree-work")
        .execute(),
    ).toEqual([{ status: "stopping" }]);
    expect(
      await db
        .selectFrom("outbox")
        .select("job_id")
        .where("org_id", "=", orgId)
        .where("job_name", "=", "device-grant")
        .execute(),
    ).toHaveLength(1);
    expect(
      await db
        .selectFrom("device_private_hosts")
        .select("kill_acked_at")
        .where("id", "=", "host")
        .execute(),
    ).toEqual([{ kill_acked_at: null }]);
    expect(
      await db
        .selectFrom("audit_events")
        .select("detail")
        .where("org_id", "=", orgId)
        .where("action", "=", "device.enrollment_debt_discarded")
        .orderBy("id")
        .execute(),
    ).toEqual(
      ["background_tasks", "sandbox_operation_intents"].map((table) => ({
        detail: { reason: "terminal_erasure", scope: kind, table, count: 1 },
      })),
    );
  },
);
