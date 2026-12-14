import { startTestPostgres } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, expect, it } from "vitest";
import { kernelDb } from "../../src/db/kernel-schema.js";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import {
  accountErasureBatch,
  accountResidual,
  accountRootBatch,
  accountRootBlocker,
} from "../../src/erasure/account-batches.js";
import { AccountDeviceCleanup } from "../../src/erasure/device-cleanup.js";
import { orgCatalogDrift } from "../../src/erasure/org-catalog.js";
import { asPlatform, withOrgScope } from "../../src/infra/database/org-scope.js";
import { KERNEL_MIGRATIONS_DIR } from "../../src/kernel.js";
import { handlesFor } from "../helpers/identity.js";
import { seedConversation } from "../helpers/tool-fixtures.js";

let server: Awaited<ReturnType<typeof startTestPostgres>>;
let pool: ReturnType<typeof createDb>;
beforeAll(async () => {
  server = await startTestPostgres();
  await migrate(server.url, { schema: "capybara", dir: KERNEL_MIGRATIONS_DIR });
  pool = createDb(server.url, 2);
});
afterAll(async () => {
  await pool?.destroy();
  await server?.stop();
});

it("erases client entry loads and cascades them when the package is deleted", async () => {
  const db = kernelDb(pool);
  const subject = "build-load-erasure";
  const other = "build-load-preserved";
  const build = "d".repeat(64);
  await db
    .insertInto("accounts")
    .values([
      { id: subject, display_name: "Erased", status: "disabled", erasure_requested: true },
      { id: other, display_name: "Preserved" },
    ])
    .execute();
  await db
    .insertInto("extension_packages")
    .values({
      sha256: build,
      name: "erase-build",
      package_name: "erase-build",
      version: "1.0.0",
      size: "1",
      section: "{}",
      blob_store: "pg",
      source: "file",
      source_ref: "fixture",
      uploaded_by: null,
    })
    .execute();
  await db
    .insertInto("extension_client_builds")
    .values({
      package_sha256: build,
      plugin: "erase-build",
      entry: "./dist/client/client.mjs",
      styles: [],
      assets: [],
      integrity: "{}",
      sizes: "{}",
      api_version: 1,
      object_prefix: "erase-build/",
    })
    .execute();
  await db
    .insertInto("client_build_loads")
    .values([
      { account_id: subject, build },
      { account_id: other, build },
    ])
    .execute();

  const loads = () =>
    db.selectFrom("client_build_loads").select("account_id").where("build", "=", build).execute();
  await asPlatform("check and erase an account's build loads", async () => {
    expect(await accountResidual(db, subject)).toBe("account-reference-client_build_loads");
    expect(await db.transaction().execute((tx) => accountErasureBatch(tx, subject, null))).toEqual({
      removed: 1,
    });
    expect(await accountResidual(db, subject)).toBeUndefined();
  });
  expect(await loads()).toEqual([{ account_id: other }]);

  await db.deleteFrom("extension_packages").where("sha256", "=", build).execute();
  expect(await loads()).toEqual([]);
});

it("recognizes the migrated erasure catalog after adding browser kill containment", async () => {
  expect(await orgCatalogDrift(kernelDb(pool))).toBeUndefined();
});

it("removes all of an erased account's browser kill evidence", async () => {
  const db = kernelDb(pool);
  const accountId = "incident-erasure-subject";
  const remaining = { accountId: "incident-other", evidence: "loaded" as const };
  await db
    .insertInto("accounts")
    .values({
      id: accountId,
      display_name: "Erased",
      erasure_requested: true,
      status: "disabled",
    })
    .execute();
  const at = new Date();
  const { id } = await db
    .insertInto("extension_kill_exposures")
    .values({
      plugin: "incident-account-erasure",
      version: "1.0.0",
      sha512: "e".repeat(128),
      generation: 1,
      builds: [],
      window_start: at,
      window_end: at,
      report: JSON.stringify({
        affectedOrgIds: ["incident-org"],
        people: [{ accountId, evidence: "active" }, remaining],
        tokens: [{ id: "token", accountId }],
        appSessions: [{ id: "session", accountId }],
        shares: [{ id: "share", accountId, orgId: "incident-org" }],
        auditEvents: [{ id: "1", accountId, orgId: null }],
      }),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  await asPlatform("Erase deployment incident evidence", async () => {
    expect(await accountResidual(db, accountId)).toBe("account-reference-extension_kill_exposures");
    expect(
      await db.transaction().execute((tx) => accountErasureBatch(tx, accountId, null)),
    ).toEqual({ removed: 1 });
    expect(await accountResidual(db, accountId)).toBeUndefined();
  });
  const { report } = await db
    .selectFrom("extension_kill_exposures")
    .select("report")
    .where("id", "=", id)
    .executeTakeFirstOrThrow();
  expect(report).toEqual({
    affectedOrgIds: ["incident-org"],
    people: [remaining],
    tokens: [],
    appSessions: [],
    shares: [],
    auditEvents: [],
  });
});

it("erases nested audit attribution and exact connector credentials in a former org", async () => {
  const db = kernelDb(pool);
  await sql`INSERT INTO capybara.orgs(id,slug,name) VALUES('former','former','Former')`.execute(db);
  await sql`INSERT INTO capybara.accounts(id,display_name,status,erasure_requested)
    VALUES('person','Person','disabled',true)`.execute(db);
  await sql`INSERT INTO capybara.audit_events(org_id,action,actor_account_id,detail)
    SELECT 'former','trace','other','{"count":7,"nested":[{"accountId":"person","name":"Person"},{"accountId":"other","name":"Other"}]}'::jsonb FROM generate_series(1,129)`.execute(
    db,
  );
  await sql`INSERT INTO capybara.secrets(org_id,namespace,key,ciphertext) VALUES
    ('former','kernel','credentials:app:removed:user:person','a'),
    ('former','kernel','credentials:app:removed:user:person2','b'),
    ('former','plugin','credentials:app:removed:user:person','c'),
    ('former','kernel','credentials:app:removed:client','d')`.execute(db);
  const batch = () =>
    withOrgScope("former", () =>
      db.transaction().execute((tx) => accountErasureBatch(tx, "person", "former")),
    );
  expect(await batch()).toEqual({ removed: 128 });
  expect(await batch()).toEqual({ removed: 1 });
  expect(await batch()).toEqual({ removed: 1 });
  expect(await batch()).toEqual({ removed: 0 });
  expect(
    await asPlatform("Verify account cleanup", () => accountResidual(db, "person")),
  ).toBeUndefined();
  expect((await db.selectFrom("secrets").select("key").execute()).length).toBe(3);
  expect(
    await db.selectFrom("audit_events").select(["detail", "actor_account_id"]).executeTakeFirst(),
  ).toEqual({
    detail: { count: 7, nested: [{ accountId: "other", name: "Other" }] },
    actor_account_id: "other",
  });
});
it("erases an account's device delegations while preserving other accounts' rows", async () => {
  const db = kernelDb(pool);
  const orgId = "owner-org";
  const accountId = "owner-erasure";
  await sql`
    INSERT INTO capybara.orgs (id, slug, name) VALUES ('owner-org', 'owner-org', 'Device permissions');
    INSERT INTO capybara.accounts (id, display_name, status, erasure_requested)
    VALUES ('owner-erasure', 'Erased', 'disabled', true), ('owner-other', 'Preserved', 'active', false);
    INSERT INTO capybara.devices (id, org_id, owner_kind, owner_account_id)
    VALUES ('owner-device', 'owner-org', 'personal', 'owner-other'), ('erased-device','owner-org','personal','owner-erasure');
    INSERT INTO capybara.conversations (id, org_id, account_id, kind, external)
    VALUES ('owner-conv', 'owner-org', 'owner-other', 'external', '{}');
    INSERT INTO capybara.device_delegations
      (id, org_id, device_id, account_id, conversation_id, scope, decision, expires_at, revoked_at, revoked_reason)
    VALUES ('owner-grant-erased', 'owner-org', 'erased-device', 'owner-erasure', 'owner-conv', '{}', '{}', now() + interval '1 day', now(), 'owner'),
      ('owner-grant-kept', 'owner-org', 'owner-device', 'owner-other', 'owner-conv', '{}', '{}', now() + interval '1 day', null, null);
  `.execute(db);

  const residual = () =>
    asPlatform("Verify device decision cleanup", () => accountResidual(db, accountId));
  const batch = () =>
    withOrgScope(orgId, () =>
      db.transaction().execute((tx) => accountErasureBatch(tx, accountId, orgId)),
    );

  expect(await residual()).toBe("account-reference-device_delegations");
  expect(await batch()).toEqual({ removed: 1 });
  expect(await batch()).toEqual({ removed: 0 });
  expect(await residual()).toBe("account-reference-devices");
  expect(
    (await sql`SELECT id FROM capybara.device_delegations WHERE org_id = ${orgId}`.execute(db))
      .rows,
  ).toEqual([{ id: "owner-grant-kept" }]);
});

it("clears an erased account's decision on a directory of another person's conversation", async () => {
  const db = kernelDb(pool);
  await sql`INSERT INTO capybara.orgs(id,slug,name) VALUES('dirs','dirs','Dirs');
    INSERT INTO capybara.accounts(id,display_name,status,erasure_requested)
      VALUES('dir-decider','Decider','disabled',true), ('dir-owner','Owner','active',false);
    INSERT INTO capybara.devices (id, org_id, owner_kind, owner_account_id)
      VALUES ('dir-dev','dirs','personal','dir-owner');
    INSERT INTO capybara.conversations (id, org_id, account_id, kind, external)
      VALUES ('dir-conv','dirs','dir-owner','external','{}');
    INSERT INTO capybara.conversation_device_directories
      (id, org_id, root_conversation_id, device_id, path, granted_by, expires_at)
    VALUES ('dir-kept','dirs','dir-conv','dir-dev','/kept','dir-decider',now() + interval '1 day')`.execute(
    db,
  );
  expect(await asPlatform("Verify account cleanup", () => accountResidual(db, "dir-decider"))).toBe(
    "account-reference-conversation_device_directories",
  );
  const batch = () =>
    withOrgScope("dirs", () =>
      db.transaction().execute((tx) => accountErasureBatch(tx, "dir-decider", "dirs")),
    );
  expect(await batch()).toEqual({ removed: 1 });
  expect(await batch()).toEqual({ removed: 0 });
  expect(
    await asPlatform("Verify account cleanup", () => accountResidual(db, "dir-decider")),
  ).toBeUndefined();
  expect(
    await db.selectFrom("conversation_device_directories").select(["id", "granted_by"]).execute(),
  ).toEqual([{ id: "dir-kept", granted_by: null }]);
});

it("transfers members-only agents only to an active owner on the access list", async () => {
  const db = kernelDb(pool);
  await sql`INSERT INTO capybara.orgs(id,slug,name) VALUES('team','team','Team')`.execute(db);
  await sql`INSERT INTO capybara.accounts(id,display_name,status,erasure_requested) VALUES
    ('owner','Owner','disabled',true),('a','A','disabled',false),('b','B','active',false),('c','C','active',false)`.execute(
    db,
  );
  await sql`INSERT INTO capybara.memberships(org_id,account_id,role) VALUES
    ('team','a','owner'),('team','b','owner'),('team','c','owner')`.execute(db);
  await sql`INSERT INTO capybara.agents(id,org_id,visibility,owner_account_id,current_version)
    VALUES('agent','team','members','owner',1)`.execute(db);
  await sql`INSERT INTO capybara.agent_members(agent_id,account_id) VALUES('agent','a')`.execute(
    db,
  );
  const batch = () =>
    withOrgScope("team", () =>
      db.transaction().execute((tx) => accountErasureBatch(tx, "owner", "team")),
    );
  expect(await batch()).toEqual({ removed: 0, blocked: "shared-agent-successor" });
  await sql`INSERT INTO capybara.agent_members(agent_id,account_id) VALUES('agent','c')`.execute(
    db,
  );
  expect(await batch()).toEqual({ removed: 1 });
  expect(
    await db
      .selectFrom("agents")
      .select("owner_account_id")
      .where("id", "=", "agent")
      .executeTakeFirst(),
  ).toEqual({ owner_account_id: "c" });
});

it("removes private versions in bounded batches and preserves the shared agent's history", async () => {
  const db = kernelDb(pool);
  await sql`INSERT INTO capybara.orgs(id,slug,name) VALUES ('hist','hist','Hist')`.execute(db);
  await sql`INSERT INTO capybara.accounts(id,display_name,status,erasure_requested) VALUES
    ('writer','Writer','disabled',true),('reader','Reader','active',false)`.execute(db);
  await sql`INSERT INTO capybara.agents(id,org_id,visibility,owner_account_id,current_version)
    VALUES('private','hist','private','writer',129),('survive','hist','org','reader',1)`.execute(
    db,
  );
  await sql`INSERT INTO capybara.agent_versions(agent_id,version,definition,created_by)
    SELECT 'private',i,'{}'::jsonb,'writer' FROM generate_series(1,129) i`.execute(db);
  await sql`INSERT INTO capybara.agent_versions(agent_id,version,definition,created_by)
    VALUES('survive',1,'{}','writer')`.execute(db);
  await sql`INSERT INTO capybara.api_tokens(id,kind,org_id,role,name,token_hash,created_by)
    VALUES('svc','service','hist','member','svc','svc-hash','writer')`.execute(db);
  const batch = () =>
    withOrgScope("hist", () =>
      db.transaction().execute((tx) => accountErasureBatch(tx, "writer", "hist")),
    );
  expect(await batch()).toEqual({ removed: 128 });
  for (let i = 0; i < 4; i++) expect(await batch()).toEqual({ removed: 1 });
  expect(await batch()).toEqual({ removed: 0 });
  expect(
    await db
      .selectFrom("agent_versions")
      .select(["agent_id", "created_by"])
      .where("agent_id", "in", ["private", "survive"])
      .execute(),
  ).toEqual([{ agent_id: "survive", created_by: null }]);
  expect(
    await db
      .selectFrom("api_tokens")
      .select(["created_by", "revoked_at"])
      .where("id", "=", "svc")
      .executeTakeFirst(),
  ).toEqual({ created_by: null, revoked_at: null });
});

it("detects a shared eval fixture copied from a private source before the source disappears", async () => {
  const db = kernelDb(pool);
  const { orgId, accountId, agentId, conversationId } = await seedConversation(pool);
  await sql`INSERT INTO capybara.accounts(id,display_name) VALUES ('reviewer','Reviewer')`.execute(
    db,
  );
  const {
    rows: [set],
  } = await sql<{ id: string }>`INSERT INTO capybara.eval_sets(org_id,agent_id,name,created_by)
    VALUES(${orgId},${agentId},'Preserved','reviewer') RETURNING id`.execute(db);
  await sql`INSERT INTO capybara.eval_cases(set_id,org_id,source_conversation_id,source_run_id,agent_version,title,snapshot,snapshot_bytes,plan_step,plan_run,added_by)
    VALUES(${set?.id},${orgId},${conversationId},'r',1,'Copied','{}',2,'{}','{}','reviewer')`.execute(
    db,
  );
  expect(await withOrgScope(orgId, () => accountRootBlocker(db, orgId, accountId))).toBe(
    "private-source-eval",
  );
  await sql`UPDATE capybara.accounts SET erasure_requested=true,status='disabled' WHERE id=${accountId}`.execute(
    db,
  );
  const remove = () =>
    withOrgScope(orgId, () =>
      db.transaction().execute((tx) => accountRootBatch(tx, orgId, accountId)),
    );
  expect(await remove()).toEqual({ removed: 1 });
  expect(await remove()).toEqual({ removed: 0 });
  expect(
    await db.selectFrom("eval_sets").select("name").where("org_id", "=", orgId).executeTakeFirst(),
  ).toEqual({ name: "Preserved" });
});

it("redacts an org audit row identified by a hidden platform token under enforced RLS", async () => {
  const { orgId, accountId } = await seedConversation(pool);
  const scoped = kernelDb(createDb(server.url, 1, undefined, { rls: "enforce" }));
  const rollback = new Error("restore temporary policies and role");
  try {
    await expect(
      withOrgScope(orgId, () =>
        scoped.transaction().execute(async (tx) => {
          await sql`UPDATE capybara.accounts SET erasure_requested=true,status='disabled' WHERE id=${accountId}`.execute(
            tx,
          );
          await sql`INSERT INTO capybara.accounts(id,display_name) VALUES('rls-owner','RLS owner')`.execute(
            tx,
          );
          await sql`UPDATE capybara.agents SET owner_account_id='rls-owner' WHERE org_id=${orgId}`.execute(
            tx,
          );
          await sql`INSERT INTO capybara.api_tokens(id,kind,account_id,name,token_hash,created_by)
        VALUES('hidden','personal',${accountId},'token','hidden-hash',${accountId})`.execute(tx);
          await sql`INSERT INTO capybara.audit_events(org_id,action,actor_token_id) VALUES(${orgId},'rls','hidden')`.execute(
            tx,
          );
          const role = sql.id("account_erasure_rls_role");
          await sql`CREATE ROLE ${role} NOSUPERUSER NOBYPASSRLS`.execute(tx);
          await sql`GRANT USAGE ON SCHEMA capybara TO ${role}`.execute(tx);
          await sql`GRANT SELECT,UPDATE,DELETE ON ALL TABLES IN SCHEMA capybara TO ${role}`.execute(
            tx,
          );
          await sql`ALTER TABLE capybara.api_tokens ENABLE ROW LEVEL SECURITY`.execute(tx);
          await sql`ALTER TABLE capybara.api_tokens FORCE ROW LEVEL SECURITY`.execute(tx);
          await sql`SET LOCAL ROLE ${role}`.execute(tx);
          expect(
            await tx.selectFrom("api_tokens").select("id").where("id", "=", "hidden").execute(),
          ).toEqual([]);
          expect(await accountErasureBatch(tx, accountId, orgId)).toEqual({ removed: 1 });
          expect(
            await tx
              .selectFrom("audit_events")
              .select("actor_token_id")
              .where("action", "=", "rls")
              .executeTakeFirst(),
          ).toEqual({ actor_token_id: null });
          expect(
            await tx.selectFrom("api_tokens").select("id").where("id", "=", "hidden").execute(),
          ).toEqual([]);
          throw rollback;
        }),
      ),
    ).rejects.toBe(rollback);
  } finally {
    await scoped.destroy();
  }
});

it("erases sealed credentials addressed to either side and keeps settled org usage", async () => {
  const db = kernelDb(pool);
  const { orgId, accountId: survivor, conversationId } = await seedConversation(pool);
  const target = "sealed-target";
  await sql`INSERT INTO capybara.accounts(id,display_name,status,erasure_requested) VALUES
    (${target},'Target','disabled',true),('second-recipient','Recipient','active',false)`.execute(
    db,
  );
  await sql`INSERT INTO capybara.account_initial_passwords(account_id,recipient_account_id,conversation_id,run_id,call_id,master_key_id,ciphertext,expires_at)
    VALUES(${target},${survivor},${conversationId},'r','a','key','sealed',now()),
    (${survivor},${target},${conversationId},'r','b','key','sealed',now()),
    ('second-recipient',${survivor},${conversationId},'r','c','key','sealed',now())`.execute(db);
  await sql`INSERT INTO capybara.model_budget_member_usage(org_id,account_id,period_start,bucket,tokens,amount)
    VALUES(${orgId},${target},current_date,'USD',70,2),(${orgId},${survivor},current_date,'USD',30,1)`.execute(
    db,
  );
  await sql`INSERT INTO capybara.model_budget_org_usage(org_id,period_start,bucket,tokens,amount,shard)
    VALUES(${orgId},current_date,'USD',100,3,0)`.execute(db);
  const batch = () =>
    withOrgScope(orgId, () =>
      db.transaction().execute((tx) => accountErasureBatch(tx, target, orgId)),
    );
  expect(await batch()).toEqual({ removed: 2 });
  expect(await batch()).toEqual({ removed: 1 });
  expect(await batch()).toEqual({ removed: 0 });
  expect(
    await db
      .selectFrom("account_initial_passwords")
      .select("account_id")
      .where("conversation_id", "=", conversationId)
      .execute(),
  ).toEqual([{ account_id: "second-recipient" }]);
  expect(
    await db
      .selectFrom("model_budget_member_usage")
      .select("tokens")
      .where("org_id", "=", orgId)
      .execute(),
  ).toEqual([{ tokens: "30" }]);
  expect(
    await db
      .selectFrom("model_budget_org_usage")
      .select("tokens")
      .where("org_id", "=", orgId)
      .execute(),
  ).toEqual([{ tokens: "100" }]);
});

it("stops a personal automation and deletes its history only after the active run settles", async () => {
  const db = kernelDb(pool);
  await sql`INSERT INTO capybara.orgs(id,slug,name) VALUES ('tasks','tasks','Tasks')`.execute(db);
  await sql`INSERT INTO capybara.accounts(id,display_name,status,erasure_requested) VALUES
    ('task-owner','Task owner','disabled',true),('other-task-owner','Other','active',false)`.execute(
    db,
  );
  await sql`INSERT INTO capybara.agents(id,org_id,visibility,owner_account_id,current_version)
    VALUES('tasks-agent','tasks','org','other-task-owner',1)`.execute(db);
  await sql`INSERT INTO capybara.automations(id,org_id,account_id,agent_id,name,prompt,trigger,mode)
    VALUES ('erase-task','tasks','task-owner','tasks-agent','Erase','Prompt','{"kind":"event"}','new'),
           ('keep-task','tasks','other-task-owner','tasks-agent','Keep','Prompt','{"kind":"event"}','new')`.execute(
    db,
  );
  await sql`INSERT INTO capybara.automation_runs(id,org_id,automation_id,trigger_key,status)
    VALUES ('erasure-automation-run','tasks','erase-task','fixture','running')`.execute(db);
  await sql`
    INSERT INTO capybara.devices (id, org_id, owner_kind, owner_account_id)
    VALUES ('task-device', 'tasks', 'personal', 'task-owner');
    INSERT INTO capybara.device_delegations
      (id, org_id, device_id, account_id, task_id, scope, decision, expires_at)
    VALUES ('task-delegation', 'tasks', 'task-device', 'task-owner', 'erase-task',
      '{}', '{}', now() + interval '1 day');
  `.execute(db);
  const batch = () =>
    withOrgScope("tasks", () =>
      db.transaction().execute((tx) => accountErasureBatch(tx, "task-owner", "tasks")),
    );
  expect(await batch()).toEqual({ removed: 1 });
  expect(await batch()).toEqual({ removed: 0, blocked: "private-automation-run" });
  await db
    .updateTable("automation_runs")
    .set({ status: "completed" })
    .where("id", "=", "erasure-automation-run")
    .execute();
  expect(await batch()).toEqual({ removed: 1 });
  expect(await batch()).toEqual({ removed: 1 });
  expect(
    await db
      .selectFrom("device_delegations")
      .select("id")
      .where("id", "=", "task-delegation")
      .execute(),
  ).toEqual([]);
  expect(
    await db.selectFrom("automations").select("id").where("id", "=", "erase-task").execute(),
  ).toEqual([{ id: "erase-task" }]);
  expect(await batch()).toEqual({ removed: 1 });
  expect(
    await db.selectFrom("automations").select("id").where("org_id", "=", "tasks").execute(),
  ).toEqual([{ id: "keep-task" }]);
});

it("removes personal facts and links from a surviving inbox item without erasing the recipient's content", async () => {
  const db = kernelDb(pool);
  const { orgId, accountId: recipient } = await seedConversation(pool);
  const target = "declining-person";
  await sql`INSERT INTO capybara.accounts(id,display_name,status,erasure_requested,email)
    VALUES(${target},'Iris','disabled',true,'iris@example.test')`.execute(db);
  await sql`INSERT INTO capybara.inbox_items(id,org_id,account_id,source,kind,title,body,detail,link,expires_at)
    VALUES('declined',${orgId},${recipient},'kernel','automation_offer_declined','Keep the title',
    'Iris declined this work for Agent.','{"declinedBy":{"id":"declining-person","name":"Iris"},"agent":{"id":"agent","name":"Agent"}}',
    '/admin/accounts/declining-person',now())`.execute(db);
  await sql`INSERT INTO capybara.audit_events(org_id,action,target,detail)
    VALUES(${orgId},'account.updated',${target},'{"displayName":"Iris","via":"cli","role":"admin","exactCount":9007199254740993,"reviewer":{"accountId":"other","name":"Olga"},"notification":{"email":["iris@example.test","team@example.test"],"name":"Team digest"}}')`.execute(
    db,
  );
  const batch = () =>
    withOrgScope(orgId, () =>
      db.transaction().execute((tx) => accountErasureBatch(tx, target, orgId)),
    );
  expect(await batch()).toEqual({ removed: 1 });
  expect(await batch()).toEqual({ removed: 1 });
  expect(await batch()).toEqual({ removed: 0 });
  expect(
    await db
      .selectFrom("inbox_items")
      .select(["title", "body", "detail", "link"])
      .where("id", "=", "declined")
      .executeTakeFirst(),
  ).toEqual({
    title: "Keep the title",
    body: "",
    detail: { agent: { id: "agent", name: "Agent" } },
    link: null,
  });
  expect(
    await db
      .selectFrom("audit_events")
      .select(["target", "detail"])
      .where("org_id", "=", orgId)
      .executeTakeFirst(),
  ).toEqual({
    target: null,
    detail: {
      via: "cli",
      exactCount: 9007199254740992,
      role: "admin",
      reviewer: { accountId: "other", name: "Olga" },
      notification: { email: ["team@example.test"], name: "Team digest" },
    },
  });
  const exact = await sql<{
    count: string;
  }>`SELECT detail->>'exactCount' AS count FROM capybara.audit_events WHERE org_id=${orgId}`.execute(
    db,
  );
  expect(exact.rows[0]?.count).toBe("9007199254740993");
});

it("leaves an administrator's arbitrary structured deployment setting intact while erasing a linked identity", async () => {
  const db = kernelDb(pool);
  const id = "external-selector";
  await sql`INSERT INTO capybara.accounts(id,display_name,status,erasure_requested) VALUES(${id},'Subject','disabled',true)`.execute(
    db,
  );
  await sql`INSERT INTO capybara.identities(source,external_id,account_id) VALUES('sso:directory','shared-code',${id})`.execute(
    db,
  );
  const documentation = {
    items: [{ source: "sso:directory", externalId: "shared-code" }],
    example: id,
  };
  await sql`INSERT INTO capybara.deployment_settings(key,value) VALUES ('sample-config',${JSON.stringify(documentation)}::jsonb)`.execute(
    db,
  );
  const batch = () =>
    asPlatform("Verify the account identity source", () =>
      db.transaction().execute((tx) => accountErasureBatch(tx, id, null)),
    );
  expect(await batch()).toEqual({ removed: 1 });
  expect(await batch()).toEqual({ removed: 0 });
  expect(
    await db
      .selectFrom("deployment_settings")
      .select("value")
      .where("key", "=", "sample-config")
      .executeTakeFirst(),
  ).toEqual({ value: documentation });
});

it("drops a subject-directed inbox action while keeping another action, the link and quoted prose", async () => {
  const db = kernelDb(pool);
  const { orgId, accountId: recipient } = await seedConversation(pool);
  const target = "person.1";
  await sql`INSERT INTO capybara.accounts(id,display_name,status,erasure_requested)
    VALUES(${target},'First','disabled',true)`.execute(db);
  const action = (id: string) => ({
    id,
    label: { en: "Assign", zh: "分配" },
    uiAction: { contribution: "task", actionId: "assign", payload: { accountId: id } },
  });
  const actions = [action(target), action("personx1")];
  await sql`INSERT INTO capybara.inbox_items(id,org_id,account_id,source,plugin,kind,title,body,actions,dedupe_key,link,expires_at)
    VALUES('shared-action',${orgId},${recipient},'plugin','example','task','Task','Quote mentions person.1',
    ${JSON.stringify(actions)}::jsonb,'alert:account:person.1','/p/example/users/personx1',now())`.execute(
    db,
  );
  const batch = () =>
    withOrgScope(orgId, () =>
      db.transaction().execute((tx) => accountErasureBatch(tx, target, orgId)),
    );
  expect(await batch()).toEqual({ removed: 1 });
  expect(await batch()).toEqual({ removed: 0 });
  expect(
    await db
      .selectFrom("inbox_items")
      .select(["body", "link", "actions", "dedupe_key"])
      .where("id", "=", "shared-action")
      .executeTakeFirst(),
  ).toEqual({
    body: "Quote mentions person.1",
    link: "/p/example/users/personx1",
    actions: [action("personx1")],
    dedupe_key: null,
  });
});

it("audits live commands, trees, host kills and detached debt at terminal account erasure", async () => {
  const orgId = "debt-org";
  const accountId = "debt-owner";
  const db = kernelDb(pool);
  await sql`
    INSERT INTO capybara.orgs(id,slug,name) VALUES ('debt-org','debt-org','Debt');
    INSERT INTO capybara.accounts(id,display_name,status,erasure_requested)
      VALUES ('debt-owner','Owner','disabled',true);
    INSERT INTO capybara.devices(id,org_id,owner_kind,owner_account_id,deleted_at,files_destroyed_at)
      VALUES ('debt-device','debt-org','personal','debt-owner',now(),now());
    INSERT INTO capybara.device_machines(org_id,device_id,account_id,credential_hash,name,os,arch,revoked_at,legacy_settlement_fence)
      VALUES ('debt-org','debt-device','debt-owner','old-debt-machine','Machine','linux','x64',now(),gen_random_uuid());
    INSERT INTO capybara.device_work_bindings(id,org_id,device_id,account_id,instance_id,tag,service,placement_id,tree_id,required_scope,status,machine_id,epoch)
      VALUES ('active-debt','debt-org','debt-device','debt-owner','instance','tag',null,null,null,'{}','started-or-unknown',gen_random_uuid(),'epoch'),
        ('active-tree','debt-org','debt-device','debt-owner','instance',null,'local-agents.agents','p','tree','{}','running',gen_random_uuid(),'epoch');
    INSERT INTO capybara.device_private_hosts(id,org_id,device_id,host,granted_by,revoked_at,kill_tags)
      VALUES ('host-debt','debt-org','debt-device','db.test:5432','debt-owner',now(),ARRAY['tag']);
    INSERT INTO capybara.device_host_services(org_id,device_id,extension,service,stop_owed_at)
      VALUES ('debt-org','debt-device','legacy','server',now());
    INSERT INTO capybara.device_enrollment_debts(org_id,device_id,account_id,machine_id,epoch,id,instance_id,tag)
      SELECT 'debt-org','debt-device','debt-owner',gen_random_uuid(),'epoch','same-id','instance',n::text
      FROM generate_series(1,129) n;
  `.execute(db);
  const h = handlesFor(pool);
  const cleanup = new AccountDeviceCleanup(h.db, h.txHost, {
    retireForErasure: async () => {},
    oweErasureVerification: async () => undefined,
    eraseHistoricalMachine: async () => false,
    revokeOrgMachine: async () => false,
  });
  const batch = () =>
    withOrgScope(orgId, () => h.txHost.run(() => cleanup.batch(orgId, accountId)));
  const remaining = () =>
    db.selectFrom("device_enrollment_debts").select("id").where("org_id", "=", orgId).execute();
  expect(await asPlatform("Check debt ownership", () => accountResidual(db, accountId))).toBe(
    "account-reference-device_enrollment_debts",
  );
  expect(await batch()).toEqual({ done: false });
  expect(await remaining()).toHaveLength(129);
  expect(await batch()).toEqual({ done: false });
  expect(await remaining()).toHaveLength(1);
  expect(await batch()).toEqual({ done: false });
  expect(await remaining()).toHaveLength(0);
  for (let pass = 0; pass < 6; pass++) if ((await batch()).done) break;
  expect(
    await db.selectFrom("devices").select("id").where("id", "=", "debt-device").execute(),
  ).toEqual([]);
  const audits = await db
    .selectFrom("audit_events")
    .select("detail")
    .where("org_id", "=", orgId)
    .where("action", "=", "device.enrollment_debt_discarded")
    .orderBy("id")
    .execute();
  expect(audits).toEqual(
    [
      ["device_host_services", 1],
      ["device_enrollment_debts", 128],
      ["device_enrollment_debts", 1],
      ["device_work_bindings", 2],
      ["device_machines", 1],
      ["device_private_hosts", 1],
    ].map(([table, count]) => ({
      detail: { reason: "terminal_erasure", scope: "account", table, count },
    })),
  );
});
