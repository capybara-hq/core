import { startTestPostgres } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type KernelSchemaDb, kernelDb } from "../../src/db/kernel-schema.js";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import { readRestartWork } from "../../src/device-access/restart/work.js";
import { KERNEL_MIGRATIONS_DIR } from "../../src/kernel.js";
import { seedRestartWork } from "./restart-work-fixture.js";

const target = {
  orgId: "o",
  deviceId: "d",
  accountId: "a",
  machineId: "12345678-1234-4123-8123-123456789012",
  epoch: "ep",
  placementId: "slot",
  digest: `sha256:${"a".repeat(64)}`,
  nextDigest: `sha256:${"b".repeat(64)}`,
  hostConsentId: "host",
  serviceConsentId: "svc",
};
let pg: Awaited<ReturnType<typeof startTestPostgres>>,
  pool: ReturnType<typeof createDb>,
  db: KernelSchemaDb;

beforeAll(async () => {
  pg = await startTestPostgres();
  await migrate(pg.url, { schema: "capybara", dir: KERNEL_MIGRATIONS_DIR });
  pool = createDb(pg.url, 1);
  db = kernelDb(pool);
  await sql`
 INSERT INTO capybara.orgs (id,slug,name) VALUES ('o','o','One');
 INSERT INTO capybara.accounts (id,display_name) VALUES ('a','Alice');
 INSERT INTO capybara.devices (id,org_id,owner_kind,owner_account_id,provider)
   VALUES ('d','o','personal','a','device-local');
 INSERT INTO capybara.device_machines (id,org_id,device_id,account_id,credential_hash,name,os,arch)
   VALUES ('12345678-1234-4123-8123-123456789012','o','d','a','hash','Test','darwin','arm64');
 INSERT INTO capybara.device_owner_consents
   (id,org_id,device_id,account_id,machine_id,epoch,kind,service,files_digest,revision,decision,revoked_at,revoked_reason)
   SELECT c.id,'o','d','a',m.id,'ep',c.kind,c.service,c.digest,c.revision,'{}',c.revoked_at,c.reason
   FROM capybara.device_machines m CROSS JOIN (VALUES
    ('host','hostServices',NULL,NULL,1,NULL,NULL),
    ('svc','service','local-agents.agents','sha256:'||repeat('a',64),1,now(),'replaced'),
    ('successor','service','local-agents.agents','sha256:'||repeat('b',64),2,NULL,NULL)
   ) c(id,kind,service,digest,revision,revoked_at,reason)`.execute(db);
  await seedRestartWork(db, target);
});
afterAll(async () => {
  await pool?.destroy();
  await pg?.stop();
});

async function withChange(change: string, check: (changed: KernelSchemaDb) => Promise<void>) {
  const rollback = new Error("discard fixture change");
  await expect(
    db.transaction().execute(async (trx) => {
      await sql.raw(change).execute(trx);
      await check(trx);
      throw rollback;
    }),
  ).rejects.toBe(rollback);
}

it("projects every stopping tree in byte order with original launch and dispatch identities", async () => {
  const rows = await readRestartWork(db, target);
  expect(rows).toEqual(
    ["tree-a", "tree_B", "tree_C"].map((id, index) => ({
      ordinal: index + 1,
      treeId: id,
      instanceId: "restart-instance",
      bindingId: `binding-${id}`,
      bindingRevision: 1,
      conversationId: `chat-${id}`,
      startId: `dispatch-${id}`,
      dispatchedAt: "2026-12-01T01:02:03.456789Z",
      decisionDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
      launchDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
      modeId: `mode-${id}`,
      modeRevision: 1,
      hostConsentId: "host",
      hostConsentRevision: 1,
      serviceConsentId: "svc",
      serviceConsentRevision: 1,
    })),
  );
  expect(new Set(rows?.map((row) => row.decisionDigest)).size).toBe(3);
  expect(new Set(rows?.map((row) => row.launchDigest)).size).toBe(3);
});

it.each([
  ["wrong tree", "UPDATE capybara.device_local_launches SET tree_id='swap' WHERE tree_id='tree_C'"],
  [
    "unknown dispatch",
    "UPDATE capybara.device_host_decisions SET dispatched_at=NULL WHERE tree_id='tree_C'",
  ],
  [
    "substituted launch",
    "UPDATE capybara.device_host_decisions SET decision='{\"outcome\":\"accepted\"}' WHERE tree_id='tree_C'",
  ],
  [
    "stop acknowledged",
    "UPDATE capybara.device_local_launches SET stop_acknowledged=true WHERE tree_id='tree_C'",
  ],
  [
    "wrong grant",
    "UPDATE capybara.device_local_launches SET service_consent_id='successor' WHERE tree_id='tree_C'",
  ],
  [
    "delegated",
    "UPDATE capybara.device_work_dependencies SET authority_kind='delegation' WHERE authority_kind='person-mode' AND binding_id='binding-tree_C'",
  ],
  [
    "other work",
    "UPDATE capybara.device_work_bindings SET status='running' WHERE tree_id='tree_C'",
  ],
  [
    "missing stop",
    "DELETE FROM capybara.device_provider_stop_evidence WHERE source_id='binding-tree_C'",
  ],
  ["missing binding", "DELETE FROM capybara.device_work_bindings WHERE tree_id='tree_C'"],
])("refuses the entire set on %s", async (_, change) => {
  await withChange(change, async (changed) =>
    expect(await readRestartWork(changed, target)).toBeUndefined(),
  );
});

// Retries and user follow-ups keep earlier claims in the same placement.
const anotherClaim = `INSERT INTO capybara.device_host_decisions
  (id,org_id,device_id,account_id,conversation_id,kind,placement_id,tree_id,turn_id,scope,dispatched_at,decision,closed_at)
  SELECT 'another',org_id,device_id,account_id,conversation_id,kind,placement_id,tree_id,'extra',scope,
    dispatched_at,decision,closed_at FROM capybara.device_host_decisions WHERE tree_id='tree_C';`;

it.each([
  [
    "same count but two dispatches for one tree",
    `${anotherClaim}DELETE FROM capybara.device_host_decisions WHERE tree_id='tree_B'`,
  ],
  [
    "orphan dispatch",
    anotherClaim +
      "UPDATE capybara.device_host_decisions SET tree_id='unmatched' WHERE id='another'",
  ],
  [
    "dispatch of uncertain outcome",
    anotherClaim +
      `UPDATE capybara.device_host_decisions SET decision='{"outcome":"uncertain"}' WHERE id='another'`,
  ],
  [
    "closed but unsent follow-up without accepted delivery evidence",
    anotherClaim +
      `UPDATE capybara.device_host_decisions SET decision='{"outcome":"unsent"}' WHERE id='another'`,
  ],
  [
    "unknown decision shape",
    `${anotherClaim}UPDATE capybara.device_host_decisions SET decision='{}' WHERE id='another'`,
  ],
  [
    "open request",
    anotherClaim +
      "UPDATE capybara.device_host_decisions SET kind='request',closed_at=NULL WHERE id='another'",
  ],
  [
    "closed tree",
    anotherClaim +
      `UPDATE capybara.device_host_decisions SET kind='request',decision='{"treeEnded":true}' WHERE id='another'`,
  ],
  [
    "foreign decision scope",
    "UPDATE capybara.device_host_decisions SET account_id='other' WHERE tree_id='tree_C'",
  ],
  [
    "invalid dispatch scope",
    "UPDATE capybara.device_host_decisions SET scope='null' WHERE tree_id='tree_C'",
  ],
  [
    "grant revision changed",
    "UPDATE capybara.device_owner_consents SET revision=4 WHERE kind='hostServices'",
  ],
  ["missing successor grant", "DELETE FROM capybara.device_owner_consents WHERE id='successor'"],
  [
    "owner revoked",
    "UPDATE capybara.device_owner_consents SET revoked_reason='owner' WHERE id='svc'",
  ],
  ["incomplete grant", "DELETE FROM capybara.device_work_dependencies WHERE authority_id='host'"],
  [
    "stale mode",
    "UPDATE capybara.device_person_modes SET revoked_at=now(),revoked_reason='mode_change' WHERE id='mode-tree_C'",
  ],
  [
    "unrelated stop reason",
    "UPDATE capybara.device_work_bindings SET stop_reason='withdrawn' WHERE tree_id='tree_C'",
  ],
  ["instance mismatch", "UPDATE capybara.device_instances SET handle='{}'"],
  [
    "reassigned machine",
    "UPDATE capybara.device_local_launches SET machine_id=gen_random_uuid() WHERE tree_id='tree_C'",
  ],
  ["missing launch", "DELETE FROM capybara.device_local_launches WHERE tree_id='tree_C'"],
  [
    "unaccepted launch",
    "UPDATE capybara.device_local_launches SET outcome=NULL WHERE tree_id='tree_C'",
  ],
  [
    "reported exit",
    "UPDATE capybara.device_local_launches SET death_reported=true WHERE tree_id='tree_C'",
  ],
  [
    "retired debt",
    "UPDATE capybara.device_provider_stop_evidence SET retired_at=now() WHERE source_id='binding-tree_C'",
  ],
  [
    "settled debt",
    "UPDATE capybara.device_provider_stop_evidence SET settled_at=now() WHERE source_id='binding-tree_C'",
  ],
  [
    "additional debt",
    `INSERT INTO capybara.device_provider_stop_evidence
    (org_id,device_id,source_kind,source_id,target_kind,target_id,machine_id,epoch)
    SELECT org_id,device_id,'operation','other','tag','other',machine_id,epoch
    FROM capybara.device_provider_stop_evidence LIMIT 1`,
  ],
  [
    "unresolved command",
    `INSERT INTO capybara.sandbox_operation_intents
    (operation_id,org_id,account_id,device_id,root_conversation_id,conversation_id,ordinal,method,input_hash,input,epochs,provider,
     provider_version,deadline,retain_until,state,execution_id,outcome_unknown,tag,rules,instance_id,instance_created_at)
    VALUES ('pending','o','a','d','chat-tree_C','chat-tree_C',0,'exec','hash','{}','{}','device-local','1',
    now(),now(),'revoked','execution',true,'11111111-2222-7333-8444-555555555555','{}','restart-instance',now())`,
  ],
])("does not select a subset on %s", async (_, change) => {
  await withChange(change, async (changed) =>
    expect(await readRestartWork(changed, target)).toBeUndefined(),
  );
});

it("requires the live original service approval and rotation reason when the digest is unchanged", async () => {
  const same = { ...target, nextDigest: target.digest };
  expect(await readRestartWork(db, same)).toBeUndefined();
  await withChange(
    `DELETE FROM capybara.device_owner_consents WHERE id='successor';
 UPDATE capybara.device_owner_consents SET revoked_at=NULL,revoked_reason=NULL WHERE id='svc';`,
    async (changed) => {
      expect(await readRestartWork(changed, same)).toBeUndefined();
      await sql`UPDATE capybara.device_work_bindings SET stop_reason='digest_changed'`.execute(
        changed,
      );
      expect(await readRestartWork(changed, same)).toHaveLength(3);
      expect(await readRestartWork(changed, target)).toBeUndefined();
    },
  );
});

it("allows subsequent accepted turns and ignores settled historical trees", async () => {
  const original = await readRestartWork(db, target);
  await withChange(anotherClaim, async (changed) => {
    await sql`UPDATE capybara.device_host_decisions SET decision='{"outcome":"accepted"}' WHERE id='another'`.execute(
      changed,
    );
    expect(await readRestartWork(changed, target)).toEqual(original);
    await sql`UPDATE capybara.device_host_decisions SET tree_id='past',decision='{"outcome":"accepted","launch":true}' WHERE id='another';
   INSERT INTO capybara.device_provider_stop_evidence
   (org_id,device_id,source_kind,source_id,target_kind,target_id,machine_id,epoch,settled_at)
   SELECT org_id,device_id,'binding','past','tree','["slot","past"]',machine_id,epoch,now()
   FROM capybara.device_provider_stop_evidence LIMIT 1`.execute(changed);
    expect(await readRestartWork(changed, target)).toEqual(original);
  });
});

it("retains a launch accepted on a fresh tree after recovery of an unsent message", async () => {
  const original = await readRestartWork(db, target);
  await withChange(
    `UPDATE capybara.device_host_decisions SET scope=scope||
  '{"retryReason":"unsent","previousTreeId":"old","treeGoneRetried":false}'::jsonb WHERE tree_id='tree_C'`,
    async (changed) => {
      const rows = await readRestartWork(changed, target);
      expect(rows).toHaveLength(3);
      expect(rows?.[2]?.decisionDigest).not.toBe(original?.[2]?.decisionDigest);
    },
  );
});
