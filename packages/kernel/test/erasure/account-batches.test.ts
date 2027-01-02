import { randomBytes, randomUUID } from "node:crypto";
import { startTestPostgres } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type KernelSchemaDb, kernelDb } from "../../src/db/kernel-schema.js";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import { DeviceRelogin } from "../../src/dial-in/relogin.js";
import { cancelPending, UnverifiableDecision } from "../../src/dial-in/relogin-ownership.js";
import {
  accountErasureBatch,
  accountResidual,
  accountRootBatch,
  accountRootBlocker,
} from "../../src/erasure/account-batches.js";
import { AccountErasure } from "../../src/erasure/account-worker.js";
import { AccountDeviceCleanup } from "../../src/erasure/device-cleanup.js";
import { eraseOrgBatch, orgResidual } from "../../src/erasure/org-batches.js";
import { orgCatalogDrift } from "../../src/erasure/org-catalog.js";
import { sha256Hex } from "../../src/identity/hash.js";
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
      (id, org_id, device_id, account_id, conversation_id, scope, decision, revoked_at, revoked_reason)
    VALUES ('owner-grant-erased', 'owner-org', 'erased-device', 'owner-erasure', 'owner-conv', '{}', '{}', now(), 'owner'),
      ('owner-grant-kept', 'owner-org', 'owner-device', 'owner-other', 'owner-conv', '{}', '{}', null, null);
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

it("erases a former owner's read position without erasing the current owner's position", async () => {
  const db = kernelDb(pool);
  const orgId = "read-org";
  const subject = "read-subject";
  await sql`
    INSERT INTO capybara.orgs(id,slug,name) VALUES ('read-org','read-org','Read');
    INSERT INTO capybara.accounts(id,display_name,status,erasure_requested)
      VALUES ('read-subject','Erased','disabled',true),('read-other','Preserved','active',false);
    INSERT INTO capybara.conversations(id,org_id,account_id,kind,external)
      VALUES ('read-one','read-org','read-other','external','{}');
    INSERT INTO capybara.conversation_output_reads(org_id,conversation_id,account_id,latest_seq,read_seq)
      VALUES ('read-org','read-one','read-subject',1,1),('read-org','read-one','read-other',2,0);
  `.execute(db);
  const residual = () =>
    asPlatform("verify read position cleanup", () => accountResidual(db, subject));
  expect(await residual()).toBe("account-reference-conversation_output_reads");
  await withOrgScope(orgId, async () => {
    expect(await db.transaction().execute((tx) => accountErasureBatch(tx, subject, orgId))).toEqual(
      { removed: 1 },
    );
    expect(
      await db
        .selectFrom("conversation_output_reads")
        .select(["account_id", "latest_seq", "read_seq"])
        .where("org_id", "=", orgId)
        .execute(),
    ).toEqual([{ account_id: "read-other", latest_seq: "2", read_seq: "0" }]);
  });
  expect(await residual()).toBeUndefined();
});

it("erases a previous owner's local read attempts without deleting a successor's attempt", async () => {
  const db = kernelDb(pool);
  const orgId = "slot-org";
  const subject = "slot-subject";
  await sql`
    INSERT INTO capybara.orgs(id,slug,name) VALUES ('slot-org','slot-org','Slot');
    INSERT INTO capybara.accounts(id,display_name,status,erasure_requested)
      VALUES ('slot-subject','Erased','disabled',true),('slot-other','Preserved','active',false);
    INSERT INTO capybara.conversations(id,org_id,account_id,kind,external)
      VALUES ('slot-one','slot-org','slot-other','external','{}');
    INSERT INTO capybara.conversation_local_read_slots
      (org_id,conversation_id,account_id,device_id,method,sequence,request_id,started_at,expires_at,permit_digest)
    VALUES
      ('slot-org','slot-one','slot-subject','old','readLocalGoal',1,gen_random_uuid(),now(),now()+interval '30 seconds',repeat('a',64)),
      ('slot-org','slot-one','slot-other','new','readLocalCommands',2,gen_random_uuid(),now(),now()+interval '30 seconds','spent');
  `.execute(db);
  const residual = () =>
    asPlatform("verify local read cleanup", () => accountResidual(db, subject));
  expect(await residual()).toBe("account-reference-conversation_local_read_slots");
  await withOrgScope(orgId, async () => {
    expect(await db.transaction().execute((tx) => accountErasureBatch(tx, subject, orgId))).toEqual(
      { removed: 1 },
    );
    expect(
      await db
        .selectFrom("conversation_local_read_slots")
        .select(["account_id", "device_id"])
        .where("org_id", "=", orgId)
        .execute(),
    ).toEqual([{ account_id: "slot-other", device_id: "new" }]);
  });
  expect(await residual()).toBeUndefined();
});

it("clears a former owner's entire title candidate and preserves the new owner's conversations", async () => {
  const db = kernelDb(pool);
  const orgId = "title-org";
  const subject = "title-subject";
  const other = "title-other";
  await sql`
    INSERT INTO capybara.orgs(id,slug,name) VALUES ('title-org','title-org','Title');
    INSERT INTO capybara.accounts(id,display_name,status,erasure_requested)
      VALUES ('title-subject','Erased','disabled',true),('title-other','Preserved','active',false);
  `.execute(db);
  const candidate = (accountId: string) => ({
    accountId,
    deviceId: "device",
    modeId: "mode",
    turnId: "turn",
    binding: {
      decisionId: "decision",
      bindingId: "binding",
      treeId: "tree",
      placementId: "placement",
    },
    completion: { terminalSeq: 3, messageIds: ["message"] },
  });
  for (const id of [subject, other]) {
    await sql`INSERT INTO capybara.conversations(id,org_id,account_id,kind,external,local_title_candidate)
      VALUES (${id},${orgId},${other},'external','{}',${JSON.stringify(candidate(id))}::jsonb)`.execute(
      db,
    );
  }
  const residual = () => asPlatform("verify candidate cleanup", () => accountResidual(db, subject));
  expect(await residual()).toBe("account-reference-conversations");
  await withOrgScope(orgId, async () => {
    const batch = () => db.transaction().execute((tx) => accountErasureBatch(tx, subject, orgId));
    expect(await batch()).toEqual({ removed: 1 });
    expect(await batch()).toEqual({ removed: 0 });
    expect(
      await db
        .selectFrom("conversations")
        .select(["id", "local_title_candidate"])
        .where("org_id", "=", orgId)
        .orderBy("id")
        .execute(),
    ).toEqual([
      { id: other, local_title_candidate: candidate(other) },
      { id: subject, local_title_candidate: null },
    ]);
  });
  expect(await residual()).toBeUndefined();
});

it("erases only the subject's local launch and protects foreign evidence before cascade", async () => {
  const db = kernelDb(pool);
  const orgId = "launch-org";
  const subject = "launch-subject";
  const other = "launch-other";
  await sql`
    INSERT INTO capybara.orgs(id,slug,name) VALUES ('launch-org','launch-org','Launch');
    INSERT INTO capybara.accounts(id,display_name,status,erasure_requested)
      VALUES ('launch-subject','Erased','disabled',true),('launch-other','Preserved','active',false);
    INSERT INTO capybara.conversations(id,org_id,account_id,kind,external)
      VALUES ('launch-one','launch-org','launch-other','external','{}'),
             ('launch-two','launch-org','launch-other','external','{}');
  `.execute(db);
  const launch = (conversation_id: string, account_id: string) => ({
    org_id: orgId,
    conversation_id,
    account_id,
    device_id: account_id,
    machine_id: randomUUID(),
    epoch: "epoch",
    instance_id: "instance",
    service: "local-agents.agents",
    digest: "digest",
    placement_id: randomUUID(),
    tree_id: randomUUID(),
    binding_id: randomUUID(),
    mode_id: randomUUID(),
    mode_revision: 1,
    host_consent_id: randomUUID(),
    host_consent_revision: 1,
    service_consent_id: randomUUID(),
    service_consent_revision: 1,
    outcome: "accepted",
    death_reported: true,
    stop_acknowledged: true,
    resume: null,
  });
  const kept = launch("launch-two", other);
  const keptOptions = { model: "model-b", effort: "high" };
  await db
    .insertInto("device_local_launches")
    .values([
      {
        ...launch("launch-one", subject),
        launch_options: JSON.stringify({ model: "model-a", effort: "low" }),
      },
      { ...kept, launch_options: JSON.stringify(keptOptions) },
    ])
    .execute();
  const residual = () =>
    asPlatform("verify local launch cleanup", () => accountResidual(db, subject));
  expect(await residual()).toBe("account-reference-device_local_launches");
  await withOrgScope(orgId, async () => {
    expect(await accountRootBlocker(db, orgId, other)).toBe("shared-conversation-tree");
    expect(await db.transaction().execute((tx) => accountErasureBatch(tx, subject, orgId))).toEqual(
      { removed: 1 },
    );
    expect(await accountRootBlocker(db, orgId, other)).toBeUndefined();
  });
  expect(await residual()).toBeUndefined();
  const rows = () =>
    db.selectFrom("device_local_launches").selectAll().where("org_id", "=", orgId).execute();
  expect(await rows()).toEqual([{ ...kept, launch_options: keptOptions }]);
  await db.deleteFrom("conversations").where("org_id", "=", orgId).execute();
  expect(await rows()).toEqual([]);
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
      (id, org_id, root_conversation_id, device_id, path, granted_by)
    VALUES ('dir-kept','dirs','dir-conv','dir-dev','/kept','dir-decider')`.execute(db);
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

it("transfers a direct identity to the earliest active owner with a stable tie break", async () => {
  const db = kernelDb(pool);
  await sql`
    INSERT INTO capybara.orgs(id,slug,name) VALUES('direct','direct','Direct');
    INSERT INTO capybara.accounts(id,display_name,status,erasure_requested) VALUES
      ('direct-removed','Old','disabled',true),
      ('direct-aa','Inactive','disabled',false),
      ('direct-ab','Erasing','active',true),
      ('direct-b','Late','active',false),
      ('direct-d','First','active',false),
      ('direct-c','First too','active',false);
    INSERT INTO capybara.memberships(org_id,account_id,role,created_at) VALUES
      ('direct','direct-aa','owner','2020-01-01'),
      ('direct','direct-ab','owner','2020-01-01'),
      ('direct','direct-b','owner','2022-01-01'),
      ('direct','direct-d','owner','2021-01-01'),
      ('direct','direct-c','owner','2021-01-01');
    INSERT INTO capybara.agents(id,org_id,visibility,owner_account_id,current_version,is_direct)
      VALUES('direct-reserved','direct','org','direct-removed',1,true)`.execute(db);
  await withOrgScope("direct", () =>
    db.transaction().execute(async (tx) => {
      await accountErasureBatch(tx, "direct-removed", "direct");
      // Probe from another connection while the transfer still holds its successor lock.
      const unlocked = await db
        .selectFrom("accounts")
        .select("id")
        .where("id", "in", ["direct-b", "direct-c", "direct-d"])
        .orderBy("id")
        .forUpdate()
        .skipLocked()
        .execute();
      expect(unlocked).toEqual([{ id: "direct-b" }, { id: "direct-d" }]);
    }),
  );
  expect(
    await db
      .selectFrom("agents")
      .select("owner_account_id")
      .where("id", "=", "direct-reserved")
      .executeTakeFirstOrThrow(),
  ).toEqual({ owner_account_id: "direct-c" });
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
      (id, org_id, device_id, account_id, task_id, scope, decision)
    VALUES ('task-delegation', 'tasks', 'task-device', 'task-owner', 'erase-task',
      '{}', '{}');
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

type Outcome = "pending" | "cancelled" | "committed";
type DecisionSeed = {
  orgId: string;
  deviceId: string;
  outcome: Outcome;
  accountId?: string;
  sessionId?: string;
  predecessorId?: string;
  successorId?: string;
  candidate?: string;
};
const HOUR = 3_600_000;
const OWNERSHIP = "device_relogin-ownership";
const UNATTRIBUTABLE = "device_relogin-unattributable";
const RESIDUAL = "account-reference-device_relogin";
const credential = () => `cap_dev_${randomBytes(32).toString("base64url")}`;
const outcomeOf = (i: number): Outcome =>
  i % 3 === 0 ? "pending" : i % 3 === 1 ? "cancelled" : "committed";

async function decide(db: KernelSchemaDb, row: DecisionSeed) {
  const candidate = row.candidate ?? credential();
  const pending = row.outcome === "pending";
  await db
    .insertInto("device_relogin")
    .values({
      candidate_hash: sha256Hex(candidate),
      code_hash: sha256Hex(randomUUID()),
      org_id: row.orgId,
      device_id: row.deviceId,
      predecessor_id: row.predecessorId ?? randomUUID(),
      successor_id: row.outcome === "committed" ? (row.successorId ?? randomUUID()) : null,
      outcome: row.outcome,
      account_id: pending ? (row.accountId ?? null) : null,
      session_id: pending ? (row.sessionId ?? randomUUID()) : null,
      provider: pending ? "device-local" : null,
      machine: pending ? JSON.stringify({ name: "Laptop" }) : null,
      expires_at: pending ? new Date(Date.now() + HOUR) : null,
    })
    .execute();
  return { candidate, hash: sha256Hex(candidate), deviceId: row.deviceId };
}

async function machine(db: KernelSchemaDb, orgId: string, deviceId: string, accountId: string) {
  const row = await db
    .insertInto("device_machines")
    .values({
      org_id: orgId,
      device_id: deviceId,
      account_id: accountId,
      credential_hash: sha256Hex(randomUUID()),
      name: "Laptop",
      os: "linux",
      arch: "x64",
      revoked_at: new Date(),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  return row.id;
}

type OrgBatch = { done?: boolean; blocked?: string };
/** A fresh account worker per call, as after a restart; only its per-org batch runs. */
function accountWorker(source: typeof pool = pool) {
  const h = handlesFor(source);
  const devices = new AccountDeviceCleanup(h.db, h.txHost, {
    retireForErasure: async () => {},
    oweErasureVerification: async () => undefined,
    eraseHistoricalMachine: async () => false,
    revokeOrgMachine: async () => false,
  });
  const erasure = new AccountErasure(
    h.db,
    h.txHost,
    { get: () => ({ files: { deletedRetentionDays: 30 } }) } as never,
    { lockForRemoval: async () => {} } as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    devices,
  ) as unknown as { orgBatch(orgId: string, accountId: string, since: Date): Promise<OrgBatch> };
  return {
    h,
    orgBatch: (orgId: string, accountId: string) => erasure.orgBatch(orgId, accountId, new Date()),
  };
}
const accountBatch = (orgId: string, accountId: string) => {
  const { h, orgBatch } = accountWorker();
  return withOrgScope(orgId, () => h.txHost.run(() => orgBatch(orgId, accountId)));
};
const orgPurge = (orgId: string) =>
  withOrgScope(orgId, () =>
    kernelDb(pool)
      .transaction()
      .execute((tx) => eraseOrgBatch(tx, orgId, "rows")),
  );
const platformBatch = (accountId: string) =>
  asPlatform("Erase the account's deployment rows", () =>
    kernelDb(pool)
      .transaction()
      .execute((tx) => accountErasureBatch(tx, accountId, null)),
  );
const residualOf = (accountId: string) =>
  asPlatform("Verify account cleanup", () => accountResidual(kernelDb(pool), accountId));
const cancel = (orgId: string, deviceId: string, hash: string) =>
  withOrgScope(orgId, () =>
    kernelDb(pool)
      .transaction()
      .execute((tx) => cancelPending(tx, orgId, deviceId, hash)),
  );
async function hashesIn(orgId: string) {
  const rows = await kernelDb(pool)
    .selectFrom("device_relogin")
    .select("candidate_hash")
    .where("org_id", "=", orgId)
    .orderBy("candidate_hash")
    .execute();
  return rows.map((r) => r.candidate_hash);
}
const decisionRow = (hash: string) =>
  kernelDb(pool)
    .selectFrom("device_relogin")
    .selectAll()
    .where("candidate_hash", "=", hash)
    .executeTakeFirst();
async function parents(orgId: string, sessionId: string) {
  const { rows } = await sql<{ devices: string; machines: string; sessions: string }>`SELECT
    (SELECT count(*) FROM capybara.devices WHERE org_id = ${orgId}) AS devices,
    (SELECT count(*) FROM capybara.device_machines WHERE org_id = ${orgId}) AS machines,
    (SELECT count(*) FROM capybara.sessions WHERE id = ${sessionId}) AS sessions`.execute(pool);
  return rows[0];
}
async function discards(orgId: string) {
  const { rows } = await sql<{ n: string }>`SELECT count(*) AS n FROM capybara.audit_events
    WHERE org_id = ${orgId} AND action = 'device.enrollment_debt_discarded'`.execute(pool);
  return Number(rows[0]?.n);
}
async function copies(hashes: string[]) {
  const patterns = hashes.map((h) => `%${h}%`);
  const { rows } = await sql<{ n: string }>`SELECT
    (SELECT count(*) FROM capybara.audit_events WHERE detail::text LIKE ANY(${patterns}::text[])
      OR coalesce(target, '') LIKE ANY(${patterns}::text[]))
    + (SELECT count(*) FROM capybara.outbox WHERE data::text LIKE ANY(${patterns}::text[]))
    + (SELECT count(*) FROM capybara.data_erasure_requests
      WHERE coalesce(progress::text, '') || coalesce(blocked_reason, '') LIKE ANY(${patterns}::text[])) AS n`.execute(
    pool,
  );
  return Number(rows[0]?.n);
}
/** After the purge both finish modes meet an unknown outcome and never reissue. */
async function expectUnknown(orgId: string, row: { candidate: string; deviceId: string }) {
  const h = handlesFor(pool);
  let reissued = 0;
  const relogin = new DeviceRelogin(
    h.db,
    h.txHost,
    { onInOrg: async () => [] },
    {
      replace: async () => {
        reissued++;
        return randomUUID();
      },
    },
  );
  const target = { orgId, deviceId: row.deviceId, candidate: row.candidate };
  for (const input of [
    { ...target, mode: "resolve" as const },
    { ...target, mode: "commit" as const, original: credential() },
  ])
    await expect(withOrgScope(orgId, () => relogin.finish(input))).rejects.toMatchObject({
      code: "device_sign_in.code_invalid",
    });
  expect(reissued).toBe(0);
}

async function seedDecisions(prefix: string, outsider: boolean) {
  const db = kernelDb(pool);
  const orgId = `${prefix}-org`;
  const unrelatedOrg = `${prefix}-unrelated`;
  const subject = `${prefix}-subject`;
  const other = `${prefix}-other`;
  const sessionId = `${prefix}-session`;
  await db
    .insertInto("orgs")
    .values([
      { id: orgId, slug: orgId, name: "Purged", deleted_at: new Date() },
      { id: unrelatedOrg, slug: unrelatedOrg, name: "Unrelated" },
    ])
    .execute();
  await db
    .insertInto("accounts")
    .values([
      { id: subject, display_name: "Subject", status: "disabled", erasure_requested: true },
      { id: other, display_name: "Other" },
    ])
    .execute();
  // The subject's membership is already gone; its session survives.
  await db
    .insertInto("sessions")
    .values({
      id: sessionId,
      account_id: subject,
      refresh_hash: `${prefix}-refresh`,
      expires_at: new Date(Date.now() + HOUR),
    })
    .execute();
  const candidates = Array.from({ length: 129 }, credential).sort((a, b) =>
    sha256Hex(a) < sha256Hex(b) ? -1 : 1,
  );
  const rows: { candidate: string; hash: string; deviceId: string }[] = [];
  for (const [i, candidate] of candidates.entries()) {
    // Device ids ascend while candidate hashes descend. Every device is retired.
    const deviceId = `${prefix}-device-${String(128 - i).padStart(3, "0")}`;
    await db
      .insertInto("devices")
      .values({
        id: deviceId,
        org_id: orgId,
        owner_kind: "personal",
        owner_account_id: subject,
        deleted_at: new Date(),
        files_destroyed_at: new Date(),
      })
      .execute();
    const predecessorId = await machine(db, orgId, deviceId, subject);
    rows.push(
      await decide(db, {
        orgId,
        deviceId,
        outcome: outcomeOf(i),
        accountId: subject,
        ...(i % 2 ? { sessionId } : {}),
        predecessorId,
        candidate,
      }),
    );
  }
  const keep: string[] = [];
  if (outsider) {
    const deviceId = `${prefix}-other-device`;
    await db
      .insertInto("devices")
      .values({
        id: deviceId,
        org_id: orgId,
        owner_kind: "personal",
        owner_account_id: other,
        deleted_at: new Date(),
        files_destroyed_at: new Date(),
      })
      .execute();
    keep.push((await decide(db, { orgId, deviceId, outcome: "cancelled" })).hash);
  }
  const unrelatedDevice = `${prefix}-unrelated-device`;
  await db
    .insertInto("devices")
    .values({
      id: unrelatedDevice,
      org_id: unrelatedOrg,
      owner_kind: "personal",
      owner_account_id: other,
    })
    .execute();
  const unrelated = await decide(db, {
    orgId: unrelatedOrg,
    deviceId: unrelatedDevice,
    outcome: "pending",
    accountId: other,
  });
  const unrelatedRow = await decisionRow(unrelated.hash);
  return { orgId, unrelatedOrg, subject, sessionId, rows, keep, unrelated, unrelatedRow };
}

it("erases 129 decisions before parents in either purge order", async () => {
  // The account purge moves first. The org purge then finds only the row outside its scope.
  const first = await seedDecisions("relogin-account-first", true);
  const hashes = first.rows.map((r) => r.hash);
  const intact = await parents(first.orgId, first.sessionId);
  expect(intact).toEqual({ devices: "130", machines: "129", sessions: "1" });
  const discarded = await discards(first.orgId);
  expect(await accountBatch(first.orgId, first.subject)).toEqual({ done: false });
  expect(await hashesIn(first.orgId)).toEqual([hashes[128], ...first.keep].sort());
  expect(await parents(first.orgId, first.sessionId)).toEqual(intact);
  expect(await accountBatch(first.orgId, first.subject)).toEqual({ done: false });
  expect(await hashesIn(first.orgId)).toEqual(first.keep);
  expect(await parents(first.orgId, first.sessionId)).toEqual(intact);
  expect(await discards(first.orgId)).toBe(discarded);
  for (const row of first.rows.slice(0, 3)) await expectUnknown(first.orgId, row);
  expect(await parents(first.orgId, first.sessionId)).toEqual(intact);
  // The next pass finds nothing of the subject's and moves on to its device cleanup.
  expect(await accountBatch(first.orgId, first.subject)).not.toMatchObject({
    blocked: expect.stringContaining("device_relogin"),
  });
  expect(await hashesIn(first.orgId)).toEqual(first.keep);
  expect(await orgPurge(first.orgId)).toEqual({ removed: 1 });
  expect(await hashesIn(first.orgId)).toEqual([]);
  expect(await withOrgScope(first.orgId, () => orgResidual(kernelDb(pool), first.orgId))).not.toBe(
    "device_relogin",
  );
  expect(await decisionRow(first.unrelated.hash)).toEqual(first.unrelatedRow);

  // The org purge moves first. The account purge rechecks the same scope and recreates nothing.
  const second = await seedDecisions("relogin-org-first", false);
  const ordered = second.rows.map((r) => r.hash);
  const before = await parents(second.orgId, second.sessionId);
  expect(await orgPurge(second.orgId)).toEqual({ removed: 128 });
  expect(await hashesIn(second.orgId)).toEqual([ordered[128]]);
  expect(await parents(second.orgId, second.sessionId)).toEqual(before);
  expect(await orgPurge(second.orgId)).toEqual({ removed: 1 });
  expect(await hashesIn(second.orgId)).toEqual([]);
  expect(await parents(second.orgId, second.sessionId)).toEqual(before);
  expect(await discards(second.orgId)).toBe(0);
  await expectUnknown(second.orgId, second.rows[0] as (typeof second.rows)[number]);
  expect(await accountBatch(second.orgId, second.subject)).not.toMatchObject({
    blocked: expect.stringContaining("device_relogin"),
  });
  expect(await hashesIn(second.orgId)).toEqual([]);
  expect(await accountBatch(second.unrelatedOrg, second.subject)).not.toMatchObject({
    blocked: expect.stringContaining("device_relogin"),
  });
  expect(await decisionRow(second.unrelated.hash)).toEqual(second.unrelatedRow);
  expect(await copies([...hashes, ...ordered])).toBe(0);
});

it("finds pending accounts without devices or sessions", async () => {
  const db = kernelDb(pool);
  const orgId = "relogin-orphans";
  const subject = "relogin-orphan-subject";
  const other = "relogin-orphan-other";
  await db.insertInto("orgs").values({ id: orgId, slug: orgId, name: "Orphans" }).execute();
  await db
    .insertInto("accounts")
    .values([
      { id: subject, display_name: "Subject", status: "disabled", erasure_requested: true },
      { id: other, display_name: "Other" },
    ])
    .execute();
  const orphan = await decide(db, {
    orgId,
    deviceId: "relogin-orphan-device",
    outcome: "pending",
    accountId: subject,
  });
  const kept = await decide(db, {
    orgId,
    deviceId: "relogin-orphan-device-2",
    outcome: "pending",
    accountId: other,
  });
  const before = await decisionRow(orphan.hash);
  // Neither expiry nor resolve turns the orphan into an ownerless terminal row.
  await expect(cancel(orgId, orphan.deviceId, orphan.hash)).rejects.toBeInstanceOf(
    UnverifiableDecision,
  );
  expect(await decisionRow(orphan.hash)).toEqual(before);
  expect(await accountBatch(orgId, subject)).toEqual({ done: false });
  expect(await hashesIn(orgId)).toEqual([kept.hash]);
  expect(await residualOf(subject)).toBeUndefined();
  await db.deleteFrom("device_relogin").where("org_id", "=", orgId).execute();
});

it("blocks either account when A names B's session", async () => {
  const db = kernelDb(pool);
  for (const firstErased of ["a", "b"] as const) {
    const prefix = `relogin-session-${firstErased}`;
    const orgId = `${prefix}-org`;
    const a = `${prefix}-a`;
    const b = `${prefix}-b`;
    const sessionId = `${prefix}-b-session`;
    const deviceId = `${prefix}-device`;
    await db.insertInto("orgs").values({ id: orgId, slug: orgId, name: "Sessions" }).execute();
    await db
      .insertInto("accounts")
      .values([
        { id: a, display_name: "A", status: "disabled", erasure_requested: true },
        { id: b, display_name: "B", status: "disabled", erasure_requested: true },
      ])
      .execute();
    await db
      .insertInto("sessions")
      .values({
        id: sessionId,
        account_id: b,
        refresh_hash: `${prefix}-refresh`,
        expires_at: new Date(Date.now() + HOUR),
      })
      .execute();
    await db
      .insertInto("devices")
      .values({ id: deviceId, org_id: orgId, owner_kind: "personal", owner_account_id: a })
      .execute();
    const row = await decide(db, { orgId, deviceId, outcome: "pending", accountId: a, sessionId });
    const before = await decisionRow(row.hash);
    for (const accountId of firstErased === "a" ? [a, b] : [b, a]) {
      expect(await accountBatch(orgId, accountId)).toEqual({ blocked: OWNERSHIP });
      expect(await platformBatch(accountId)).toEqual({ removed: 0, blocked: RESIDUAL });
      expect(await residualOf(accountId)).toBe(RESIDUAL);
    }
    expect(await decisionRow(row.hash)).toEqual(before);
    expect(
      await db.selectFrom("sessions").select("account_id").where("id", "=", sessionId).execute(),
    ).toEqual([{ account_id: b }]);
    await db.deleteFrom("device_relogin").where("org_id", "=", orgId).execute();
  }
});

it("blocks account completion on unattributable terminal rows", async () => {
  const db = kernelDb(pool);
  const subject = "relogin-unmapped-subject";
  const own = "relogin-unmapped-own";
  const foreign = "relogin-unmapped-foreign";
  await db
    .insertInto("orgs")
    .values([
      { id: own, slug: own, name: "Own", deleted_at: new Date() },
      { id: foreign, slug: foreign, name: "Foreign", deleted_at: new Date() },
    ])
    .execute();
  await db
    .insertInto("accounts")
    .values({ id: subject, display_name: "Subject", status: "disabled", erasure_requested: true })
    .execute();
  const cancelled = await decide(db, {
    orgId: own,
    deviceId: "relogin-gone-1",
    outcome: "cancelled",
  });
  const committed = await decide(db, {
    orgId: own,
    deviceId: "relogin-gone-2",
    outcome: "committed",
  });
  const blocker = await decide(db, {
    orgId: foreign,
    deviceId: "relogin-gone-3",
    outcome: "committed",
  });
  for (const row of [cancelled, committed]) {
    const before = await decisionRow(row.hash);
    await expect(cancel(own, row.deviceId, row.hash)).rejects.toBeInstanceOf(UnverifiableDecision);
    expect(await decisionRow(row.hash)).toEqual(before);
  }
  expect(await accountBatch(own, subject)).toEqual({ blocked: UNATTRIBUTABLE });
  expect(await residualOf(subject)).toBe(RESIDUAL);
  expect(await platformBatch(subject)).toEqual({ removed: 0, blocked: RESIDUAL });
  expect(await hashesIn(own)).toEqual([cancelled.hash, committed.hash].sort());

  // Its own org purge deletes them. Another org's blocker and the account block stay.
  expect(await orgPurge(own)).toEqual({ removed: 2 });
  expect(await hashesIn(own)).toEqual([]);
  expect(await hashesIn(foreign)).toEqual([blocker.hash]);
  expect(await accountBatch(own, subject)).not.toMatchObject({
    blocked: expect.stringContaining("device_relogin"),
  });
  expect(await accountBatch(foreign, subject)).toEqual({ blocked: UNATTRIBUTABLE });
  expect(await residualOf(subject)).toBe(RESIDUAL);
  // Reconciliation of the last unattributable row lifts the block.
  await db.deleteFrom("device_relogin").where("org_id", "=", foreign).execute();
  expect(await residualOf(subject)).toBeUndefined();
});

it("detects late decisions before parent deletion and final receipts", async () => {
  const db = kernelDb(pool);
  const orgId = "relogin-late";
  const subject = "relogin-late-subject";
  const other = "relogin-late-other";
  const sessionId = "relogin-late-session";
  const deviceId = "relogin-late-device";
  await db.insertInto("orgs").values({ id: orgId, slug: orgId, name: "Late" }).execute();
  await db
    .insertInto("accounts")
    .values([
      { id: subject, display_name: "Subject", status: "disabled", erasure_requested: true },
      { id: other, display_name: "Other" },
    ])
    .execute();
  await db
    .insertInto("sessions")
    .values({
      id: sessionId,
      account_id: subject,
      refresh_hash: "relogin-late-refresh",
      expires_at: new Date(Date.now() + HOUR),
    })
    .execute();
  await db
    .insertInto("devices")
    .values({
      id: deviceId,
      org_id: orgId,
      owner_kind: "personal",
      owner_account_id: subject,
      deleted_at: new Date(),
      files_destroyed_at: new Date(),
    })
    .execute();
  const missing = "relogin-late-missing";
  const survivors: [string, DecisionSeed][] = [
    ["direct", { orgId, deviceId: missing, outcome: "pending", accountId: subject }],
    ["reverse", { orgId, deviceId: missing, outcome: "pending", accountId: other, sessionId }],
    ["device-derived", { orgId, deviceId, outcome: "cancelled" }],
    ["unmapped", { orgId, deviceId: missing, outcome: "committed" }],
  ];
  for (const [kind, seed] of survivors) {
    const { hash } = await decide(db, seed);
    expect({ kind, residual: await residualOf(subject) }).toEqual({ kind, residual: RESIDUAL });
    expect({ kind, batch: await platformBatch(subject) }).toEqual({
      kind,
      batch: { removed: 0, blocked: RESIDUAL },
    });
    expect(
      await db.selectFrom("sessions").select("id").where("id", "=", sessionId).execute(),
    ).toEqual([{ id: sessionId }]);
    await db.deleteFrom("device_relogin").where("candidate_hash", "=", hash).execute();
  }
  expect(await residualOf(subject)).not.toBe(RESIDUAL);
});

it("rejects incoming and outgoing foreign ownership links", async () => {
  const db = kernelDb(pool);
  type Fixture = {
    orgId: string;
    foreignOrg: string;
    subject: string;
    other: string;
    deviceId: string;
    predecessorId: string;
  };
  const cases: [string, (f: Fixture) => Promise<DecisionSeed>, "refused" | "kept"][] = [
    [
      "a device of another org",
      async (f) => {
        const deviceId = `${f.deviceId}-foreign`;
        await db
          .insertInto("devices")
          .values({
            id: deviceId,
            org_id: f.foreignOrg,
            owner_kind: "personal",
            owner_account_id: f.subject,
            files_destroyed_at: new Date(),
          })
          .execute();
        return { orgId: f.orgId, deviceId, outcome: "cancelled" };
      },
      "refused",
    ],
    [
      "a pending account that does not own the device",
      async (f) => ({
        orgId: f.orgId,
        deviceId: f.deviceId,
        outcome: "pending",
        accountId: f.other,
      }),
      "refused",
    ],
    [
      "a predecessor in another org",
      async (f) => ({
        orgId: f.orgId,
        deviceId: f.deviceId,
        outcome: "cancelled",
        predecessorId: await machine(db, f.foreignOrg, f.deviceId, f.subject),
      }),
      "refused",
    ],
    [
      "a predecessor on another device",
      async (f) => {
        const deviceId = `${f.deviceId}-second`;
        await db
          .insertInto("devices")
          .values({
            id: deviceId,
            org_id: f.orgId,
            owner_kind: "personal",
            owner_account_id: f.subject,
            deleted_at: new Date(),
            files_destroyed_at: new Date(),
          })
          .execute();
        return {
          orgId: f.orgId,
          deviceId: f.deviceId,
          outcome: "cancelled",
          predecessorId: await machine(db, f.orgId, deviceId, f.subject),
        };
      },
      "refused",
    ],
    [
      "a successor of another owner",
      async (f) => ({
        orgId: f.orgId,
        deviceId: f.deviceId,
        outcome: "committed",
        predecessorId: f.predecessorId,
        successorId: await machine(db, f.orgId, f.deviceId, f.other),
      }),
      "refused",
    ],
    [
      "a session of another account",
      async (f) => {
        const sessionId = `${f.deviceId}-session`;
        await db
          .insertInto("sessions")
          .values({
            id: sessionId,
            account_id: f.other,
            refresh_hash: sessionId,
            expires_at: new Date(Date.now() + HOUR),
          })
          .execute();
        return {
          orgId: f.orgId,
          deviceId: f.deviceId,
          outcome: "pending",
          accountId: f.subject,
          sessionId,
        };
      },
      "refused",
    ],
    [
      "another org's decision naming the predecessor",
      async (f) => {
        const deviceId = `${f.deviceId}-foreign`;
        await db
          .insertInto("devices")
          .values({
            id: deviceId,
            org_id: f.foreignOrg,
            owner_kind: "personal",
            owner_account_id: f.subject,
          })
          .execute();
        await decide(db, {
          orgId: f.foreignOrg,
          deviceId,
          outcome: "cancelled",
          predecessorId: f.predecessorId,
        });
        return {
          orgId: f.orgId,
          deviceId: f.deviceId,
          outcome: "cancelled",
          predecessorId: f.predecessorId,
        };
      },
      "refused",
    ],
    [
      "another org's decision naming the predecessor of a pending one",
      async (f) => {
        const deviceId = `${f.deviceId}-foreign`;
        await db
          .insertInto("devices")
          .values({
            id: deviceId,
            org_id: f.foreignOrg,
            owner_kind: "personal",
            owner_account_id: f.subject,
          })
          .execute();
        await decide(db, {
          orgId: f.foreignOrg,
          deviceId,
          outcome: "cancelled",
          predecessorId: f.predecessorId,
        });
        return {
          orgId: f.orgId,
          deviceId: f.deviceId,
          outcome: "pending",
          accountId: f.subject,
          predecessorId: f.predecessorId,
        };
      },
      "refused",
    ],
  ];
  const fixture = async (prefix: string): Promise<Fixture> => {
    const f = {
      orgId: `${prefix}-org`,
      foreignOrg: `${prefix}-foreign`,
      subject: `${prefix}-subject`,
      other: `${prefix}-other`,
      deviceId: `${prefix}-device`,
    };
    await db
      .insertInto("orgs")
      .values([
        { id: f.orgId, slug: f.orgId, name: "Target", deleted_at: new Date() },
        { id: f.foreignOrg, slug: f.foreignOrg, name: "Foreign" },
      ])
      .execute();
    await db
      .insertInto("accounts")
      .values([
        { id: f.subject, display_name: "Subject", status: "disabled", erasure_requested: true },
        { id: f.other, display_name: "Other" },
      ])
      .execute();
    await db
      .insertInto("devices")
      .values({
        id: f.deviceId,
        org_id: f.orgId,
        owner_kind: "personal",
        owner_account_id: f.subject,
        deleted_at: new Date(),
        files_destroyed_at: new Date(),
      })
      .execute();
    return { ...f, predecessorId: await machine(db, f.orgId, f.deviceId, f.subject) };
  };
  const evidence = (f: Fixture) =>
    sql`SELECT (SELECT jsonb_agg(r ORDER BY candidate_hash) FROM capybara.device_relogin r
        WHERE org_id IN (${f.orgId}, ${f.foreignOrg})) AS decisions,
      (SELECT jsonb_agg(m.id ORDER BY m.id) FROM capybara.device_machines m
        WHERE org_id IN (${f.orgId}, ${f.foreignOrg})) AS machines,
      (SELECT jsonb_agg(d.id ORDER BY d.id) FROM capybara.devices d
        WHERE org_id IN (${f.orgId}, ${f.foreignOrg})) AS devices`.execute(pool);

  for (const [i, [name, link, cancellation]] of cases.entries()) {
    const f = await fixture(`relogin-link-${i}`);
    const row = await decide(db, await link(f));
    const before = (await evidence(f)).rows;
    const outcome = await cancel(f.orgId, row.deviceId, row.hash).then(
      () => "kept",
      (error: unknown) => (error instanceof UnverifiableDecision ? "refused" : error),
    );
    expect({ name, cancellation: outcome }).toEqual({ name, cancellation });
    expect({ name, account: await accountBatch(f.orgId, f.subject) }).toEqual({
      name,
      account: { blocked: expect.stringMatching(/^device_relogin-|^shared-device-reference$/) },
    });
    expect({ name, org: (await orgPurge(f.orgId)).blocked }).toEqual({
      name,
      org: expect.any(String),
    });
    expect({ name, evidence: (await evidence(f)).rows }).toEqual({ name, evidence: before });
    await db.deleteFrom("device_relogin").where("org_id", "in", [f.orgId, f.foreignOrg]).execute();
  }

  // Under enforced RLS the account sweep still sees a predecessor that another org hides.
  const f = await fixture("relogin-link-rls");
  const hidden = await machine(db, f.foreignOrg, f.deviceId, f.subject);
  await decide(db, {
    orgId: f.orgId,
    deviceId: f.deviceId,
    outcome: "cancelled",
    predecessorId: hidden,
  });
  const scoped = createDb(server.url, 1, undefined, { rls: "enforce" });
  const rollback = new Error("restore the temporary role and policies");
  try {
    const { h, orgBatch } = accountWorker(scoped);
    await expect(
      withOrgScope(f.orgId, () =>
        h.txHost.run(async () => {
          const tx = h.db.db;
          const role = sql.id("relogin_link_rls_role");
          await sql`CREATE ROLE ${role} NOSUPERUSER NOBYPASSRLS`.execute(tx);
          await sql`GRANT USAGE ON SCHEMA capybara TO ${role}`.execute(tx);
          await sql`GRANT SELECT,UPDATE,DELETE ON ALL TABLES IN SCHEMA capybara TO ${role}`.execute(
            tx,
          );
          for (const table of ["devices", "device_machines"])
            await sql`ALTER TABLE ${sql.id("capybara", table)} ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY`.execute(
              tx,
            );
          await sql`SET LOCAL ROLE ${role}`.execute(tx);
          expect(
            await tx.selectFrom("device_machines").select("id").where("id", "=", hidden).execute(),
          ).toEqual([]);
          expect(await orgBatch(f.orgId, f.subject)).toEqual({ blocked: OWNERSHIP });
          throw rollback;
        }),
      ),
    ).rejects.toBe(rollback);
  } finally {
    await scoped.destroy();
  }
  await db.deleteFrom("device_relogin").where("org_id", "=", f.orgId).execute();

  // Missing history alone is safe.
  const safe = await fixture("relogin-link-safe");
  await db.deleteFrom("device_machines").where("org_id", "=", safe.orgId).execute();
  await decide(db, { orgId: safe.orgId, deviceId: safe.deviceId, outcome: "committed" });
  expect(await orgPurge(safe.orgId)).toEqual({ removed: 1 });
  expect(await hashesIn(safe.orgId)).toEqual([]);
});

it("erases an account's sidebar pins before memberships while preserving other accounts' pins", async () => {
  const db = kernelDb(pool);
  const orgId = "pins-acct-org";
  const subject = "pins-acct-subject";
  const other = "pins-acct-other";
  await sql`
    INSERT INTO capybara.orgs (id, slug, name) VALUES ('pins-acct-org', 'pins-acct-org', 'Pins');
    INSERT INTO capybara.accounts (id, display_name, status, erasure_requested) VALUES
      ('pins-acct-subject', 'Erased', 'disabled', true),
      ('pins-acct-other', 'Preserved', 'active', false);
    INSERT INTO capybara.memberships (org_id, account_id, role) VALUES
      ('pins-acct-org', 'pins-acct-subject', 'member'),
      ('pins-acct-org', 'pins-acct-other', 'owner');
    INSERT INTO capybara.sidebar_pins (org_id, account_id, kind, target_id) VALUES
      ('pins-acct-org', 'pins-acct-subject', 'bot', 'bot-1'),
      ('pins-acct-org', 'pins-acct-other', 'bot', 'bot-1');
  `.execute(db);

  const residual = () =>
    asPlatform("verify sidebar pin account cleanup", () => accountResidual(db, subject));
  expect(await residual()).toBe("account-reference-memberships");
  await withOrgScope(orgId, async () => {
    // First batch deletes sidebar_pins (ordered before memberships in account-batches rules).
    expect(await db.transaction().execute((tx) => accountErasureBatch(tx, subject, orgId))).toEqual(
      { removed: 1 },
    );
    expect(
      await db
        .selectFrom("sidebar_pins")
        .select(["account_id", "target_id"])
        .where("org_id", "=", orgId)
        .execute(),
    ).toEqual([{ account_id: other, target_id: "bot-1" }]);
    // Second batch deletes membership.
    expect(await db.transaction().execute((tx) => accountErasureBatch(tx, subject, orgId))).toEqual(
      { removed: 1 },
    );
  });
  expect(await residual()).toBeUndefined();
});
