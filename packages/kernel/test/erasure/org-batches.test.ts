import { randomBytes, randomUUID } from "node:crypto";
import { startTestPostgres } from "@capybara-hq/testing";
import { type RawBuilder, sql } from "kysely";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { type KernelSchemaDb, kernelDb } from "../../src/db/kernel-schema.js";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import { eraseOrgBatch, orgCatalogDrift, orgResidual } from "../../src/erasure/org-batches.js";
import { ReloginPageChanged } from "../../src/erasure/relogin.js";
import { sha256Hex } from "../../src/identity/hash.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { KERNEL_MIGRATIONS_DIR } from "../../src/kernel.js";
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

it("removes an erased org's scope and shares from browser kill reports", async () => {
  const db = kernelDb(pool);
  const orgId = "incident-org-erasure";
  await db
    .insertInto("orgs")
    .values({ id: orgId, slug: orgId, name: orgId, deleted_at: new Date() })
    .execute();
  const otherOrgId = "incident-other-org";
  const otherShare = { id: "other-share", orgId: otherOrgId, accountId: "shared-member" };
  const person = { accountId: otherShare.accountId, evidence: "loaded" as const };
  const at = new Date();
  const { id } = await db
    .insertInto("extension_kill_exposures")
    .values({
      plugin: "incident-org-erasure",
      version: "1.0.0",
      sha512: "f".repeat(128),
      generation: 1,
      builds: [],
      window_start: at,
      window_end: at,
      report: JSON.stringify({
        affectedOrgIds: [orgId, otherOrgId],
        people: [person],
        tokens: [],
        appSessions: [],
        shares: [{ id: "share", orgId, accountId: person.accountId }, otherShare],
        auditEvents: [{ id: "1", orgId, accountId: person.accountId }],
      }),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  await withOrgScope(orgId, async () => {
    expect(await orgResidual(db, orgId)).toBe("extension_kill_exposures");
    expect(await db.transaction().execute((tx) => eraseOrgBatch(tx, orgId, "rows"))).toEqual({
      removed: 1,
    });
    expect(await orgResidual(db, orgId)).toBeUndefined();
  });
  const { report } = await db
    .selectFrom("extension_kill_exposures")
    .select("report")
    .where("id", "=", id)
    .executeTakeFirstOrThrow();
  expect(report).toEqual({
    affectedOrgIds: [otherOrgId],
    people: [person],
    tokens: [],
    appSessions: [],
    shares: [otherShare],
    auditEvents: [],
  });
});

it("bounds late audit cleanup, retains deployment audit, and blocks on live outbox work", async () => {
  const db = kernelDb(pool);
  await sql`insert into capybara.orgs (id,slug,name,deleted_at) values ('target','target','Target',now())`.execute(
    db,
  );
  await sql`insert into capybara.audit_events(org_id,action) select 'target','action' from generate_series(1,129)`.execute(
    db,
  );
  await sql`insert into capybara.audit_events(action) values ('platform')`.execute(db);
  await withOrgScope("target", async () => {
    const batch = () =>
      db.transaction().execute((handle) => eraseOrgBatch(handle, "target", "late"));
    expect(await batch()).toEqual({ removed: 128 });
    expect(await batch()).toEqual({ removed: 1 });
    expect(await orgResidual(db, "target")).toBeUndefined();
    await sql`insert into capybara.outbox(queue,job_name,job_id,org_id,data) values ('q','pending','one','target','{}')`.execute(
      db,
    );
    expect(await batch()).toEqual({ removed: 0, blocked: "outbox" });
    expect(await orgResidual(db, "target")).toBe("outbox");
  });
  expect(await db.selectFrom("audit_events").select("action").execute()).toEqual([
    { action: "platform" },
  ]);
});

it("erases the deleted org's directory sync state and keeps another org's", async () => {
  const db = kernelDb(pool);
  await sql`insert into capybara.orgs(id,slug,name,deleted_at) values
    ('dir-target','dir-target','Target',now()), ('dir-survivor','dir-survivor','Survivor',null)`.execute(
    db,
  );
  await sql`insert into capybara.directory_sync_state (org_id, plugin, last_outcome, last_error)
    values ('dir-target','slack','failed','boom'), ('dir-survivor','slack','synced',null)`.execute(
    db,
  );
  await withOrgScope("dir-target", async () => {
    expect(await orgResidual(db, "dir-target")).toBe("directory_sync_state");
    let removed = 0;
    for (let i = 0; i < 20 && (await orgResidual(db, "dir-target")) !== undefined; i++) {
      const r = await db.transaction().execute((h) => eraseOrgBatch(h, "dir-target", "rows"));
      expect(r.blocked).toBeUndefined();
      removed += r.removed;
    }
    expect(removed).toBe(1);
    expect(await orgResidual(db, "dir-target")).toBeUndefined();
  });
  expect(await db.selectFrom("directory_sync_state").select("org_id").execute()).toEqual([
    { org_id: "dir-survivor" },
  ]);
});

it("erases the deleted org's directories and read positions with their conversation and its private hosts before the device", async () => {
  const db = kernelDb(pool);
  await sql`insert into capybara.orgs(id,slug,name,deleted_at) values
    ('rules-target','rules-target','Target',now()), ('rules-survivor','rules-survivor','Survivor',null);
    insert into capybara.accounts (id, display_name) values ('rules-alice','Alice'), ('rules-bob','Bob');
    insert into capybara.devices (id, org_id, owner_kind, owner_account_id, files_destroyed_at) values
      ('rules-dev-a','rules-target','personal','rules-alice',now()),
      ('rules-dev-b','rules-survivor','personal','rules-bob',now());
    insert into capybara.conversations (id, org_id, account_id, kind, external) values
      ('rules-conv-a','rules-target','rules-alice','external','{}'),
      ('rules-conv-b','rules-survivor','rules-bob','external','{}');
    insert into capybara.local_send_windows
      (org_id,conversation_id,delivery_seq,message_seq,message_id,device_id,enrollment,expires_at) values
      ('rules-target','rules-conv-a',2,3,'a','machine-a','one',now()),
      ('rules-survivor','rules-conv-b',2,3,'b','machine-b','two',now());
    insert into capybara.local_stop_intents (org_id,conversation_id,message_seq,click_seq) values
      ('rules-target','rules-conv-a',1,2),('rules-survivor','rules-conv-b',1,3);
    insert into capybara.conversation_local_read_slots
      (org_id,conversation_id,account_id,device_id,method,sequence,request_id,started_at,expires_at,permit_digest)
    values
      ('rules-target','rules-conv-a','rules-alice','rules-dev-a','readLocalGoal',1,gen_random_uuid(),now(),now()+interval '30 seconds',repeat('a',64)),
      ('rules-survivor','rules-conv-b','rules-bob','rules-dev-b','readLocalGoal',1,gen_random_uuid(),now(),now()+interval '30 seconds','spent');
    insert into capybara.conversation_output_reads (org_id, conversation_id, account_id, latest_seq) values
      ('rules-target','rules-conv-a','rules-alice',1),
      ('rules-survivor','rules-conv-b','rules-bob',2);
    insert into capybara.device_private_hosts (id, org_id, device_id, host, granted_by) values
      ('rules-host-a','rules-target','rules-dev-a','nas.local','rules-alice'),
      ('rules-host-b','rules-survivor','rules-dev-b','nas.local','rules-bob');
    insert into capybara.conversation_device_directories
      (id, org_id, root_conversation_id, device_id, path) values
      ('rules-dir-a','rules-target','rules-conv-a','rules-dev-a','/a'),
      ('rules-dir-b','rules-survivor','rules-conv-b','rules-dev-b','/b')`.execute(db);
  await sql`UPDATE capybara.conversations SET local_title_candidate='{"deviceId":"rules-dev-a"}'
    WHERE id='rules-conv-b'`.execute(db);
  expect(await withOrgScope("rules-target", () => orgResidual(db, "rules-target"))).toBe(
    "shared-device-reference",
  );
  await sql`UPDATE capybara.conversations SET local_title_candidate='{"deviceId":"rules-dev-b"}'
    WHERE id='rules-conv-b'`.execute(db);
  await sql`UPDATE capybara.conversation_local_read_slots SET device_id='rules-dev-a'
    WHERE org_id='rules-survivor' AND conversation_id='rules-conv-b'`.execute(db);
  expect(await withOrgScope("rules-target", () => orgResidual(db, "rules-target"))).toBe(
    "shared-device-reference",
  );
  await sql`UPDATE capybara.conversation_local_read_slots SET device_id='rules-dev-b'
    WHERE org_id='rules-survivor' AND conversation_id='rules-conv-b'`.execute(db);
  await withOrgScope("rules-target", async () => {
    expect(await orgResidual(db, "rules-target")).toBe("conversations");
    // the delegated conversation phase removes the conversation; its directories go with it
    await db.deleteFrom("conversations").where("id", "=", "rules-conv-a").execute();
    expect(await orgResidual(db, "rules-target")).toBe("device_private_hosts");
    expect(await db.transaction().execute((h) => eraseOrgBatch(h, "rules-target", "rows"))).toEqual(
      { removed: 1 },
    );
    expect(await orgResidual(db, "rules-target")).not.toMatch(
      /^(device_private_hosts|conversation_)/,
    );
  });
  for (const table of [
    "local_send_windows",
    "local_stop_intents",
    "conversation_local_read_slots",
  ] as const) {
    expect(await db.selectFrom(table).select("conversation_id").execute()).toEqual([
      { conversation_id: "rules-conv-b" },
    ]);
  }
  expect(
    await db.selectFrom("conversation_output_reads").select("conversation_id").execute(),
  ).toEqual([{ conversation_id: "rules-conv-b" }]);
  expect(await db.selectFrom("device_private_hosts").select("id").execute()).toEqual([
    { id: "rules-host-b" },
  ]);
  expect(await db.selectFrom("conversation_device_directories").select("id").execute()).toEqual([
    { id: "rules-dir-b" },
  ]);
});

it("erases only the deleted org's capability denials", async () => {
  const db = kernelDb(pool);
  const target = "capability-target";
  const survivor = "capability-survivor";
  await db
    .insertInto("orgs")
    .values([
      { id: target, slug: target, name: "Target", deleted_at: new Date() },
      { id: survivor, slug: survivor, name: "Survivor" },
    ])
    .execute();
  const denial = { point: "context", extension: "org-erasure-context" };
  await db.insertInto("platform_capability_denials").values(denial).execute();
  await db
    .insertInto("org_capability_denials")
    .values([
      { ...denial, org_id: target },
      { ...denial, org_id: survivor },
    ])
    .execute();

  await withOrgScope(target, async () => {
    expect(await orgResidual(db, target)).toBe("org_capability_denials");
    const result = await db.transaction().execute((tx) => eraseOrgBatch(tx, target, "rows"));
    expect(result).toEqual({ removed: 1 });
    expect(await orgResidual(db, target)).toBeUndefined();
  });
  expect(
    await db
      .selectFrom("org_capability_denials")
      .selectAll()
      .where("extension", "=", denial.extension)
      .execute(),
  ).toEqual([{ ...denial, org_id: survivor }]);
  expect(
    await db
      .selectFrom("platform_capability_denials")
      .selectAll()
      .where("extension", "=", denial.extension)
      .execute(),
  ).toEqual([denial]);
});

it("erases the deleted org's capacity override and preserves other scopes", async () => {
  const db = kernelDb(pool);
  const target = "capacity-erasure-target";
  const survivor = "capacity-erasure-survivor";
  const plugin = "capacity-erasure-fixture";
  await db
    .insertInto("orgs")
    .values([
      { id: target, slug: target, name: "Target", deleted_at: new Date() },
      { id: survivor, slug: survivor, name: "Survivor" },
    ])
    .execute();
  await db
    .insertInto("extension_capacity_overrides")
    .values([
      { plugin, org_id: target, overrides: '{"weight":2}' },
      { plugin, org_id: survivor, overrides: '{"weight":3}' },
      { plugin, org_id: null, overrides: '{"maxLanesPerGroup":8}' },
    ])
    .execute();

  await withOrgScope(target, async () => {
    expect(await orgResidual(db, target)).toBe("extension_capacity_overrides");
    expect(await db.transaction().execute((tx) => eraseOrgBatch(tx, target, "rows"))).toEqual({
      removed: 1,
    });
    expect(await orgResidual(db, target)).toBeUndefined();
  });
  expect(
    await db
      .selectFrom("extension_capacity_overrides")
      .select(["org_id", "overrides"])
      .where("plugin", "=", plugin)
      .orderBy("org_id")
      .execute(),
  ).toEqual([
    { org_id: survivor, overrides: { weight: 3 } },
    { org_id: null, overrides: { maxLanesPerGroup: 8 } },
  ]);
});

it("removes only the deleted org's durable receipts and retains the cancellation record", async () => {
  const db = kernelDb(pool);
  await sql`insert into capybara.orgs (id,slug,name,deleted_at) values
    ('effect-target','effect-target','Target',now()), ('effect-survivor','effect-survivor','Survivor',null)`.execute(
    db,
  );
  await sql`insert into capybara.extension_effect_receipts (org_id,plugin,kind,effect_key,payload_hash) values
    ('effect-target','test-extension','trigger','key','hash'),
    ('effect-survivor','test-extension','trigger','key','hash')`.execute(db);
  await sql`insert into capybara.extension_effect_cancellations (id,plugin,reason) values
    ('effect-cancellation','test-extension','organization_deleted')`.execute(db);
  await withOrgScope("effect-target", async () => {
    expect(await orgResidual(db, "effect-target")).toBe("extension_effect_receipts");
    expect(
      await db.transaction().execute((handle) => eraseOrgBatch(handle, "effect-target", "late")),
    ).toEqual({ removed: 1 });
    expect(await orgResidual(db, "effect-target")).toBeUndefined();
  });
  expect(await db.selectFrom("extension_effect_receipts").select("org_id").execute()).toEqual([
    { org_id: "effect-survivor" },
  ]);
  expect(
    await db.selectFrom("extension_effect_cancellations").select("id").executeTakeFirst(),
  ).toEqual({ id: "effect-cancellation" });
});

it("does not cascade or detach another org's artifact that still uses a target agent", async () => {
  const db = kernelDb(pool);
  await sql`insert into capybara.orgs(id,slug,name,deleted_at) values
    ('former','former','Former',now()), ('survivor','survivor','Survivor',null)`.execute(db);
  await sql`insert into capybara.accounts(id,display_name) values ('person','Person')`.execute(db);
  await sql`insert into capybara.agents(id,org_id,owner_account_id,visibility,current_version)
    values ('shared-reference','former','person','org',1)`.execute(db);
  await sql`insert into capybara.agent_versions(agent_id,version,definition,created_by)
    values ('shared-reference',1,'{}','person')`.execute(db);
  await sql`insert into capybara.eval_sets(org_id,agent_id,name,created_by)
    values ('survivor','shared-reference','Surviving eval','person')`.execute(db);
  await withOrgScope("former", async () => {
    const batch = () =>
      db.transaction().execute((handle) => eraseOrgBatch(handle, "former", "rows"));
    expect(await batch()).toEqual({ removed: 0, blocked: "agents" });
    expect(await orgResidual(db, "former")).toBe("agents");
  });
  expect(
    await db
      .selectFrom("agent_versions")
      .select("version")
      .where("agent_id", "=", "shared-reference")
      .execute(),
  ).toEqual([{ version: 1 }]);
  expect(
    await db.selectFrom("eval_sets").select("agent_id").where("org_id", "=", "survivor").execute(),
  ).toEqual([{ agent_id: "shared-reference" }]);
  expect(
    await db.selectFrom("orgs").select("id").where("id", "=", "former").executeTakeFirst(),
  ).toBeDefined();
});

it("requires disposition for detached lifecycle work and preserves unrelated queue payloads", async () => {
  const db = kernelDb(pool);
  await sql`insert into capybara.orgs(id,slug,name,deleted_at) values ('detached','detached','Detached',now())`.execute(
    db,
  );
  await sql`insert into capybara.outbox(queue,job_name,job_id,org_id,data,dead_at) values
    ('unrelated','lifecycle','other',null,'{"mount":"org.deleted","payload":{"orgId":"detached"}}',now()),
    ('cap-kernel-lifecycle','lifecycle','matched',null,'{"mount":"org.deleted","payload":{"orgId":"detached"}}',now())`.execute(
    db,
  );
  await withOrgScope("detached", async () => {
    expect(await orgResidual(db, "detached")).toBe("outbox");
    await sql`delete from capybara.outbox where job_id = 'matched'`.execute(db);
    expect(await orgResidual(db, "detached")).toBeUndefined();
  });
  expect(
    await db.selectFrom("outbox").select("job_id").where("job_id", "=", "other").executeTakeFirst(),
  ).toBeDefined();
});

it("finds owned event detail under enforced org RLS", async () => {
  const seed = await seedConversation(pool);
  await sql`UPDATE capybara.orgs SET deleted_at=now() WHERE id=${seed.orgId}`.execute(pool);
  await sql`INSERT INTO capybara.conversation_events(conversation_id,org_id,seq,type,payload)
    VALUES (${seed.conversationId},${seed.orgId},1,'user_message','{}')`.execute(pool);
  const scoped = kernelDb(createDb(server.url, 1, undefined, { rls: "enforce" }));
  const rollback = new Error("restore the temporary role and policies");
  try {
    await expect(
      withOrgScope(seed.orgId, () =>
        scoped.transaction().execute(async (handle) => {
          const role = sql.id(`erasure_rls_${seed.orgId.replaceAll("-", "")}`);
          await sql`CREATE ROLE ${role} NOSUPERUSER NOBYPASSRLS`.execute(handle);
          await sql`GRANT USAGE ON SCHEMA capybara TO ${role}`.execute(handle);
          await sql`GRANT SELECT, UPDATE, DELETE ON ALL TABLES IN SCHEMA capybara TO ${role}`.execute(
            handle,
          );
          await sql`ALTER TABLE capybara.conversation_events ENABLE ROW LEVEL SECURITY`.execute(
            handle,
          );
          await sql`ALTER TABLE capybara.conversation_events FORCE ROW LEVEL SECURITY`.execute(
            handle,
          );
          await sql`SET LOCAL ROLE ${role}`.execute(handle);
          expect(
            await handle
              .selectFrom("conversation_events")
              .select("seq")
              .where("conversation_id", "=", seed.conversationId)
              .execute(),
          ).toEqual([{ seq: "1" }]);
          expect(await orgResidual(handle, seed.orgId)).toBe("conversation_events");
          expect(
            await handle
              .selectFrom("conversation_events")
              .select("seq")
              .where("conversation_id", "=", seed.conversationId)
              .execute(),
          ).toEqual([{ seq: "1" }]);
          throw rollback;
        }),
      ),
    ).rejects.toBe(rollback);
  } finally {
    await scoped.destroy();
  }
});

it("blocks for an unknown relation or a new cascade on a reviewed relation", async () => {
  const db = kernelDb(pool);
  expect(await orgCatalogDrift(db)).toBeUndefined();
  const rollback = new Error("restore the reviewed schema");
  await expect(
    db.transaction().execute(async (handle) => {
      await sql`create table capybara.unreviewed_tenant (org_id text references capybara.orgs on delete cascade)`.execute(
        handle,
      );
      expect(await orgCatalogDrift(handle)).toBeDefined();
      await sql`drop table capybara.unreviewed_tenant`.execute(handle);
      await sql`alter table capybara.platform_icons add column erased_org text references capybara.orgs on delete cascade`.execute(
        handle,
      );
      expect(await orgCatalogDrift(handle)).toBeDefined();
      throw rollback;
    }),
  ).rejects.toBe(rollback);
});

it("erases the deleted org's device decisions before it deletes the device", async () => {
  const db = kernelDb(pool);
  const orgId = "owner-target";
  await sql`
    INSERT INTO capybara.orgs (id, slug, name, deleted_at) VALUES
      ('owner-target', 'owner-target', 'Target', now()),
      ('owner-survivor', 'owner-survivor', 'Survivor', null);
    INSERT INTO capybara.accounts (id, display_name) VALUES ('owner-admin', 'Admin');
    INSERT INTO capybara.devices (id, org_id, owner_kind, owner_account_id, files_destroyed_at)
    VALUES ('owner-dev-a', 'owner-target', 'personal', 'owner-admin', now()),
      ('owner-dev-b', 'owner-survivor', 'personal', 'owner-admin', now());
    INSERT INTO capybara.agents (id, org_id, visibility, owner_account_id, current_version)
    VALUES ('owner-agent-a', 'owner-target', 'org', 'owner-admin', 1),
      ('owner-agent-b', 'owner-survivor', 'org', 'owner-admin', 1);
    INSERT INTO capybara.automations (id, org_id, account_id, agent_id, name, prompt, trigger, mode)
    VALUES ('owner-task-a', 'owner-target', 'owner-admin', 'owner-agent-a',
      'Target', 'Prompt', '{"kind":"event"}', 'new'),
      ('owner-task-b', 'owner-survivor', 'owner-admin', 'owner-agent-b',
      'Survivor', 'Prompt', '{"kind":"event"}', 'new');
    INSERT INTO capybara.device_delegations
      (id, org_id, device_id, account_id, task_id, scope, decision)
    VALUES ('owner-delegation-a', 'owner-target', 'owner-dev-a', 'owner-admin', 'owner-task-a', '{}', '{}'),
      ('owner-delegation-b', 'owner-survivor', 'owner-dev-b', 'owner-admin', 'owner-task-b', '{}', '{}');
INSERT INTO capybara.sandbox_operation_intents
  (operation_id,org_id,account_id,device_id,conversation_id,ordinal,method,input_hash,input,epochs,provider,provider_version,
   deadline,retain_until,state,execution_id,outcome_unknown,tag,rules,instance_id,instance_created_at)
VALUES ('org-debt','owner-target','owner-admin','owner-dev-a','old-conv',0,'exec','hash','{}','{}','test','1',
  now(),now(),'revoked','execution',true,'11111111-2222-7333-8444-555555555555','{}','instance',now());
INSERT INTO capybara.device_enrollment_debts
  (org_id,device_id,account_id,machine_id,epoch,id,placement_id,service)
VALUES ('owner-target','owner-dev-a','owner-admin',gen_random_uuid(),'epoch','debt','old','service'),
  ('owner-survivor','owner-dev-b','owner-admin',gen_random_uuid(),'epoch','debt','old','service');
INSERT INTO capybara.device_work_bindings(id,org_id,device_id,account_id,instance_id,tag,required_scope,status,stopped_at)
VALUES ('binding-a','owner-target','owner-dev-a','owner-admin','i','tag','{}','stopped',now()),('binding-b','owner-survivor','owner-dev-b','owner-admin','i','tag','{}','stopped',now());
INSERT INTO capybara.device_work_dependencies(org_id,binding_id,authority_kind,authority_id,revision,required_scope)
VALUES ('owner-target','binding-a','delegation','owner-delegation-a',1,'{}'),('owner-survivor','binding-b','delegation','owner-delegation-b',1,'{}');
  `.execute(db);

  await withOrgScope(orgId, async () => {
    expect(await db.transaction().execute((tx) => eraseOrgBatch(tx, orgId, "rows"))).toEqual({
      removed: 1,
    });
    expect(
      await db
        .selectFrom("sandbox_operation_intents")
        .select("operation_id")
        .where("org_id", "=", orgId)
        .execute(),
    ).toEqual([]);
    for (const table of [
      "device_delegations",
      "device_enrollment_debts",
      "device_work_dependencies",
      "device_work_bindings",
    ] as const) {
      expect(
        await db.selectFrom(table).select("org_id").where("org_id", "=", orgId).execute(),
      ).toEqual([{ org_id: orgId }]);
      expect(await db.transaction().execute((tx) => eraseOrgBatch(tx, orgId, "rows"))).toEqual({
        removed: 1,
      });
      expect(
        await db.selectFrom(table).select("org_id").where("org_id", "=", orgId).execute(),
      ).toEqual([]);
      expect(
        await db
          .selectFrom(table)
          .select("org_id")
          .where("org_id", "=", "owner-survivor")
          .execute(),
      ).toEqual([{ org_id: "owner-survivor" }]);
    }
    expect(
      await db
        .selectFrom("audit_events")
        .select("detail")
        .where("org_id", "=", orgId)
        .where("action", "=", "device.enrollment_debt_discarded")
        .orderBy("id")
        .execute(),
    ).toEqual([
      {
        detail: {
          reason: "terminal_erasure",
          scope: "org",
          table: "sandbox_operation_intents",
          count: 1,
        },
      },
      {
        detail: {
          reason: "terminal_erasure",
          scope: "org",
          table: "device_enrollment_debts",
          count: 1,
        },
      },
    ]);
    expect(
      await db.selectFrom("devices").select("id").where("id", "=", "owner-dev-a").execute(),
    ).toEqual([{ id: "owner-dev-a" }]);
  });
});

const credential = () => `cap_dev_${randomBytes(32).toString("base64url")}`;
const hashes = (n: number) =>
  Array.from({ length: n }, () => sha256Hex(credential())).sort((a, b) => (a < b ? -1 : 1));

async function cancelledDecision(
  db: KernelSchemaDb,
  orgId: string,
  deviceId: string,
  hash: string,
) {
  await db
    .insertInto("device_relogin")
    .values({
      candidate_hash: hash,
      code_hash: sha256Hex(randomUUID()),
      org_id: orgId,
      device_id: deviceId,
      predecessor_id: randomUUID(),
      outcome: "cancelled",
    })
    .execute();
}

/** A tombstoned org whose retired devices ascend while their decisions' hashes descend. */
async function seedPage(prefix: string, size: number) {
  const db = kernelDb(pool);
  const orgId = `${prefix}-org`;
  const owner = `${prefix}-owner`;
  await db
    .insertInto("orgs")
    .values({ id: orgId, slug: orgId, name: "Locks", deleted_at: new Date() })
    .execute();
  await db.insertInto("accounts").values({ id: owner, display_name: "Owner" }).execute();
  const ordered = hashes(size);
  const devices = ordered.map((_, i) => `${prefix}-device-${size - i}`);
  for (const [i, hash] of ordered.entries()) {
    const deviceId = devices[i] as string;
    await db
      .insertInto("devices")
      .values({
        id: deviceId,
        org_id: orgId,
        owner_kind: "personal",
        owner_account_id: owner,
        deleted_at: new Date(),
        files_destroyed_at: new Date(),
      })
      .execute();
    await cancelledDecision(db, orgId, deviceId, hash);
  }
  return { orgId, hashes: ordered, devices: [...devices].sort() };
}

class Probe extends Error {}
/** Whether another transaction holds the row lock the query asks for without waiting. */
async function held(db: KernelSchemaDb, query: RawBuilder<unknown>) {
  try {
    await db.transaction().execute(async (tx) => {
      await query.execute(tx);
      throw new Probe();
    });
  } catch (error) {
    if (error instanceof Probe) return false;
    if ((error as { code?: string }).code === "55P03") return true;
    throw error;
  }
  return false;
}

/**
 * Holds `blocked` in another transaction, starts the org purge's page and waits until the page
 * parks on it. Returns the parked backend, the page's result and the holder's release.
 */
const pendingParks: (() => Promise<unknown>)[] = [];
/** Releases every holder a failed assertion left parked, so the pool can close. */
async function releaseParks() {
  for (const release of pendingParks.splice(0)) await release();
}
async function parkPage(
  side: KernelSchemaDb,
  orgId: string,
  blocked: RawBuilder<unknown>,
  whileHeld: (tx: KernelSchemaDb) => Promise<void> = async () => {},
  progress?: (tx: KernelSchemaDb) => Promise<void>,
) {
  let release!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  let holding!: () => void;
  const holds = new Promise<void>((resolve) => {
    holding = resolve;
  });
  const holder = side.transaction().execute(async (tx) => {
    await blocked.execute(tx);
    holding();
    await released;
    await whileHeld(tx);
  });
  await holds;
  let settled = false;
  const page = withOrgScope(orgId, () =>
    side.transaction().execute(async (tx) => {
      await progress?.(tx);
      return eraseOrgBatch(tx, orgId, "rows");
    }),
  );
  page.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  pendingParks.push(async () => {
    release();
    await Promise.allSettled([holder, page]);
  });
  const waiter = await vi.waitFor(
    async () => {
      if (settled) return undefined;
      const { rows } = await sql<{ pid: number }>`SELECT pid FROM pg_stat_activity
        WHERE wait_event_type = 'Lock' AND datname = current_database()`.execute(side);
      if (!rows[0]) throw new Error("the page has not parked yet");
      return rows[0].pid;
    },
    { timeout: 30_000, interval: 10 },
  );
  expect(settled).toBe(false);
  const tuple = await sql<{ relname: string }>`SELECT c.relname FROM pg_locks l
    JOIN pg_class c ON c.oid = l.relation WHERE l.pid = ${waiter} AND l.locktype = 'tuple'`.execute(
    side,
  );
  return { tuple: tuple.rows.map((r) => r.relname), page, holder, release };
}

const lockDevice = (id: string) =>
  sql`SELECT FROM capybara.devices WHERE id = ${id} FOR NO KEY UPDATE NOWAIT`;
const lockDecision = (hash: string) =>
  sql`SELECT FROM capybara.device_relogin WHERE candidate_hash = ${hash} FOR UPDATE NOWAIT`;

it("holds device locks by ascending id before decision locks by ascending hash", async () => {
  const side = kernelDb(createDb(server.url, 4));
  try {
    // Parked at its first device, the page holds no later device and no decision.
    const atDevice = await seedPage("relogin-lock-device", 3);
    const first = atDevice.devices[0] as string;
    const device = await parkPage(
      side,
      atDevice.orgId,
      sql`SELECT FROM capybara.devices WHERE id = ${first} FOR NO KEY UPDATE`,
    );
    expect(device.tuple).toEqual(["devices"]);
    for (const id of atDevice.devices.slice(1))
      expect(await held(side, lockDevice(id))).toBe(false);
    for (const hash of atDevice.hashes) expect(await held(side, lockDecision(hash))).toBe(false);
    device.release();
    await device.holder;
    expect(await device.page).toEqual({ removed: 3 });

    // Parked at its first decision, the page holds every device and no later decision.
    const atDecision = await seedPage("relogin-lock-decision", 3);
    const decision = await parkPage(
      side,
      atDecision.orgId,
      sql`SELECT FROM capybara.device_relogin WHERE candidate_hash = ${atDecision.hashes[0]} FOR UPDATE`,
    );
    expect(decision.tuple).toEqual(["device_relogin"]);
    for (const id of atDecision.devices) expect(await held(side, lockDevice(id))).toBe(true);
    for (const hash of atDecision.hashes.slice(1))
      expect(await held(side, lockDecision(hash))).toBe(false);
    decision.release();
    await decision.holder;
    expect(await decision.page).toEqual({ removed: 3 });
    expect(
      await side
        .selectFrom("devices")
        .select("id")
        .where("org_id", "=", atDecision.orgId)
        .orderBy("id")
        .execute(),
    ).toEqual(atDecision.devices.map((id) => ({ id })));
  } finally {
    await releaseParks();
    await side.destroy();
  }
});

it("rediscovers a page whose candidates changed during a lock wait and rolls back its progress", async () => {
  const db = kernelDb(pool);
  const side = kernelDb(createDb(server.url, 4));
  try {
    const seeded = await seedPage("relogin-changed", 2);
    const request = await db
      .insertInto("data_erasure_requests")
      .values({
        kind: "org",
        org_id: seeded.orgId,
        target_id: seeded.orgId,
        stage: "rows",
        progress: JSON.stringify({ pass: 0 }),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const [late] = hashes(1);
    const parked = await parkPage(
      side,
      seeded.orgId,
      sql`SELECT FROM capybara.device_relogin WHERE candidate_hash = ${seeded.hashes[0]} FOR UPDATE`,
      // A new decision commits while the page waits for its first lock.
      (tx) => cancelledDecision(tx, seeded.orgId, seeded.devices[0] as string, late as string),
      (tx) =>
        tx
          .updateTable("data_erasure_requests")
          .set({ progress: JSON.stringify({ pass: 1 }) })
          .where("id", "=", request.id)
          .execute()
          .then(() => undefined),
    );
    parked.release();
    await parked.holder;
    await expect(parked.page).rejects.toBeInstanceOf(ReloginPageChanged);
    const all = [...seeded.hashes, late as string].sort();
    expect(
      (
        await db
          .selectFrom("device_relogin")
          .select("candidate_hash")
          .where("org_id", "=", seeded.orgId)
          .orderBy("candidate_hash")
          .execute()
      ).map((r) => r.candidate_hash),
    ).toEqual(all);
    expect(
      await db
        .selectFrom("data_erasure_requests")
        .select("progress")
        .where("id", "=", request.id)
        .executeTakeFirst(),
    ).toEqual({ progress: { pass: 0 } });
    // Rediscovery from the start takes the whole changed set.
    expect(
      await withOrgScope(seeded.orgId, () =>
        db.transaction().execute((tx) => eraseOrgBatch(tx, seeded.orgId, "rows")),
      ),
    ).toEqual({ removed: 3 });
  } finally {
    await releaseParks();
    await side.destroy();
  }
});

it("detects late decisions before parent deletion and final receipts", async () => {
  const db = kernelDb(pool);
  const orgId = "relogin-late-org-purge";
  await db
    .insertInto("orgs")
    .values({ id: orgId, slug: orgId, name: "Late", deleted_at: new Date() })
    .execute();
  await db
    .insertInto("accounts")
    .values({ id: "relogin-late-owner", display_name: "Owner" })
    .execute();
  await db
    .insertInto("devices")
    .values({
      id: "relogin-late-org-device",
      org_id: orgId,
      owner_kind: "personal",
      owner_account_id: "relogin-late-owner",
      deleted_at: new Date(),
      files_destroyed_at: new Date(),
    })
    .execute();
  await withOrgScope(orgId, async () => {
    for (const deviceId of ["relogin-late-org-device", "relogin-late-org-missing"]) {
      const [hash] = hashes(1);
      await cancelledDecision(db, orgId, deviceId, hash as string);
      expect({ deviceId, residual: await orgResidual(db, orgId) }).toEqual({
        deviceId,
        residual: "device_relogin",
      });
      expect(await db.transaction().execute((tx) => eraseOrgBatch(tx, orgId, "late"))).toEqual({
        removed: 0,
        blocked: "device_relogin",
      });
      expect(await db.transaction().execute((tx) => eraseOrgBatch(tx, orgId, "rows"))).toEqual({
        removed: 1,
      });
      expect(await orgResidual(db, orgId)).not.toBe("device_relogin");
    }
  });
  expect(await db.selectFrom("devices").select("id").where("org_id", "=", orgId).execute()).toEqual(
    [{ id: "relogin-late-org-device" }],
  );
});

it("erases the deleted org's sidebar pins before memberships and preserves another org's pins", async () => {
  const db = kernelDb(pool);
  await sql`
    INSERT INTO capybara.orgs (id, slug, name, deleted_at) VALUES
      ('pins-target', 'pins-target', 'Target', now()),
      ('pins-survivor', 'pins-survivor', 'Survivor', null);
    INSERT INTO capybara.accounts (id, display_name) VALUES ('pins-alice', 'Alice');
    INSERT INTO capybara.memberships (org_id, account_id, role) VALUES
      ('pins-target', 'pins-alice', 'owner'),
      ('pins-survivor', 'pins-alice', 'owner');
    INSERT INTO capybara.sidebar_pins (org_id, account_id, kind, target_id) VALUES
      ('pins-target', 'pins-alice', 'bot', 'bot-target'),
      ('pins-survivor', 'pins-alice', 'bot', 'bot-survivor');
  `.execute(db);

  await withOrgScope("pins-target", async () => {
    expect(await orgResidual(db, "pins-target")).toBe("sidebar_pins");
    expect(
      await db.transaction().execute((tx) => eraseOrgBatch(tx, "pins-target", "rows")),
    ).toEqual({
      removed: 1,
    });
    expect(await orgResidual(db, "pins-target")).toBe("memberships");
    expect(
      await db.transaction().execute((tx) => eraseOrgBatch(tx, "pins-target", "rows")),
    ).toEqual({
      removed: 1,
    });
    expect(await orgResidual(db, "pins-target")).toBeUndefined();
  });

  expect(
    await db
      .selectFrom("sidebar_pins")
      .select(["org_id", "target_id"])
      .where("account_id", "=", "pins-alice")
      .execute(),
  ).toEqual([{ org_id: "pins-survivor", target_id: "bot-survivor" }]);
});
