import { startTestPostgres } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, expect, it } from "vitest";
import { kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import {
  retireLegacyOperations,
  settleLegacyOperations,
  snapshotLegacyOperations,
} from "../../src/sandbox/legacy-settlement.js";
import { migrateThrough } from "./migrate-through.js";

let pg: Awaited<ReturnType<typeof startTestPostgres>>;
let db: ReturnType<typeof createDb>;

beforeAll(async () => {
  pg = await startTestPostgres();
  db = createDb(pg.url, 2);
  await migrateThrough(pg.url, "0268");
  await sql`
    INSERT INTO capybara.orgs (id,slug,name) VALUES ('one','one','One');
    INSERT INTO capybara.accounts (id,display_name) VALUES ('a','Alice');
    INSERT INTO capybara.devices (id,org_id,owner_kind,owner_account_id)
      VALUES ('dev','one','personal','a');
    INSERT INTO capybara.device_machines (org_id,device_id,account_id,credential_hash,name,os,arch,legacy_settlement_fence)
      VALUES ('one','dev','a','hash','Test','linux','arm64',gen_random_uuid());
    INSERT INTO capybara.conversations (id,org_id,account_id,kind,external)
      VALUES ('c','one','a','external','{}');
    INSERT INTO capybara.sandbox_operation_intents
      (operation_id,org_id,account_id,device_id,ordinal,method,input_hash,admission_hash,
       input,scope,epochs,provider,provider_version,instance_generation,deadline,retain_until,
       state,execution_id,revoke_acknowledged,outcome_unknown)
      SELECT id,org,'a',device,0,method,'input','admission','{}','{}','{}','provider','1','1',
        now(),now()+interval '1 day',state,'execution',false,state='revoked'
      FROM (VALUES ('bg','one','dev','backgroundStart','revoked'),('read','one','dev','readFile','revoked'),
        ('old','one','other','exec','revoked'),('foreign','two','dev','exec','revoked'),
        ('cloud','one','cloud','exec','dispatching')) t(id,org,device,method,state);
    INSERT INTO capybara.background_tasks
      (id,org_id,conversation_id,sandbox_conversation_id,device_id,run_id,call_id,trigger_account_id,
       description,command,output_path,working_root,deadline_at,retain_until,sandbox_created_at,launch_state,
       operation_id,input_digest,run_execution_id,task_tag,instance_id,instance_provider,instance_provider_version,
       instance_generation,profile_revision,ceiling_revision,cancel_requested_at)
      VALUES ('task','one','c','c','dev','run','call','a','Task','true','/workspace/out','/workspace',
        now(),now(),now(),'cancel-pending','bg','input','execution','bg','dev','provider','1','1',1,'1',now());
    INSERT INTO capybara.sandbox_operation_payload_chunks VALUES ('bg','input',0,'x');
    INSERT INTO capybara.outbox (queue,job_name,job_id,org_id,data)
      VALUES ('cap-kernel-maintenance','sandbox-operation-revoke','old-stop','one','{"operationId":"bg"}');
  `.execute(db);
  await migrateThrough(pg.url, "0269");
  await sql`
    INSERT INTO capybara.sandbox_operation_intents
      (operation_id,org_id,account_id,device_id,ordinal,method,input_hash,tag,rules,epochs,
       provider,provider_version,instance_id,instance_created_at,deadline,retain_until,state,execution_id)
      VALUES ('fresh','one','a','dev',0,'exec','input','01890fea-1234-7890-8123-456789abcdef',
        '{"publicNetwork":"open","writeRoots":[]}','{}','provider','1','dev',now(),now(),now(),'revoked','execution')
  `.execute(db);
});
afterAll(async () => {
  await db?.destroy();
  await pg?.stop();
});

it("keeps legacy stop debt, command identity, payloads and outstanding deliveries", async () => {
  const k = kernelDb(db);
  expect(
    await k
      .selectFrom("sandbox_operation_intents")
      .selectAll()
      .where("operation_id", "=", "cloud")
      .executeTakeFirst(),
  ).toMatchObject({
    legacy: true,
    tag: "cloud",
    state: "revoked",
    outcome_unknown: true,
    revoke_acknowledged: false,
  });
  expect(await k.selectFrom("sandbox_operation_payload_chunks").selectAll().execute()).toHaveLength(
    1,
  );
  expect(
    await k.selectFrom("outbox").select("job_id").where("job_id", "=", "old-stop").execute(),
  ).toHaveLength(1);
});

it("rejects an incomplete snapshot and a snapshot containing fresh or foreign work", async () => {
  for (const ids of [
    ["bg"],
    ["bg", "read", "fresh"],
    ["bg", "read", "foreign"],
    ["bg", "read", "old"],
  ]) {
    await expect(
      db.transaction().execute((trx) => settleLegacyOperations(kernelDb(trx), "one", "dev", ids)),
    ).rejects.toThrow();
  }
});

it.each([true, false])(
  "only closes the locked legacy set, preserving uncertain outcomes (retired %s)",
  async (retired) => {
    await expect(
      db.transaction().execute(async (trx) => {
        const k = kernelDb(trx);
        const snapshot = await snapshotLegacyOperations(k, "one", "dev");
        expect(snapshot).toEqual(["bg", "read"]);
        await (retired ? retireLegacyOperations : settleLegacyOperations)(
          k,
          "one",
          "dev",
          snapshot,
        );
        expect(await snapshotLegacyOperations(k, "one", "dev")).toEqual([]);
        const affected = await k.selectFrom("sandbox_operation_intents").selectAll().execute();
        for (const row of affected) {
          expect(row.revoke_acknowledged).toBe(!retired && snapshot.includes(row.operation_id));
          expect(row.owner_acknowledged_uncertain).toBe(
            retired && snapshot.includes(row.operation_id),
          );
          if (snapshot.includes(row.operation_id)) expect(row.outcome_unknown).toBe(true);
        }
        expect(await k.selectFrom("background_tasks").selectAll().executeTakeFirst()).toMatchObject(
          { launch_state: "terminal", status: "lost" },
        );
        throw new Error("rollback test changes");
      }),
    ).rejects.toThrow("rollback test changes");
  },
);

import {
  retireOwedOperations,
  snapshotOwedOperations,
} from "../../src/sandbox/legacy-settlement.js";

it("only the current owner can retire the exact mixed legacy and protocol 9 debt", async () => {
  await expect(
    db.transaction().execute(async (trx) => {
      const k = kernelDb(trx);
      await expect(snapshotOwedOperations(k, "one", "dev", "another")).rejects.toThrow();
      const ids = await snapshotOwedOperations(k, "one", "dev", "a");
      expect(ids).toEqual(["bg", "fresh", "read"]);
      await expect(retireOwedOperations(k, "one", "dev", "a", ["bg", "read"])).rejects.toThrow();
      await retireOwedOperations(k, "one", "dev", "a", ids);
      expect(await snapshotOwedOperations(k, "one", "dev", "a")).toEqual([]);
      const rows = await k
        .selectFrom("sandbox_operation_intents")
        .selectAll()
        .where("org_id", "=", "one")
        .where("device_id", "=", "dev")
        .execute();
      for (const r of rows)
        expect(r).toMatchObject({
          outcome_unknown: true,
          revoke_acknowledged: false,
          owner_acknowledged_uncertain: true,
        });
      throw new Error("rollback fixture");
    }),
  ).rejects.toThrow("rollback fixture");
});

it("allows only a proven subset of the current locked legacy snapshot", async () => {
  await expect(
    db.transaction().execute(async (trx) => {
      const k = kernelDb(trx);
      const snapshot = await snapshotLegacyOperations(k, "one", "dev");
      for (const invalid of [[], ["bg", "bg"], ["foreign"], ["fresh"], ["old"]])
        await expect(settleLegacyOperations(k, "one", "dev", snapshot, invalid)).rejects.toThrow();
      await settleLegacyOperations(k, "one", "dev", snapshot, ["bg"]);
      expect(await snapshotLegacyOperations(k, "one", "dev")).toEqual(["read"]);
      await expect(settleLegacyOperations(k, "one", "dev", snapshot, ["read"])).rejects.toThrow();
      expect(await k.selectFrom("background_tasks").selectAll().executeTakeFirst()).toMatchObject({
        launch_state: "terminal",
        status: "lost",
      });
      throw new Error("rollback subset");
    }),
  ).rejects.toThrow("rollback subset");
});
