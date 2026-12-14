import { randomUUID } from "node:crypto";
import { startTestPostgres } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createDb } from "../../src/db/pool.js";
import { snapshotDebt } from "../../src/devices/debt-settlement.js";
import { settleHostDebt, UNKNOWN_ENROLLMENT } from "../../src/devices/enrollment-debt.js";
import { OwnerDecisions } from "../../src/devices/owner-decisions.service.js";
import { OwnerLock } from "../../src/devices/owner-lock.js";
import { KernelDb } from "../../src/infra/database/kernel-db.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { TransactionHost } from "../../src/infra/database/transaction-host.js";
import { createLogger } from "../../src/log.js";
import { ceilingWritesOver } from "../helpers/identity.js";
import { migrateThrough } from "./migrate-through.js";

let pg: Awaited<ReturnType<typeof startTestPostgres>>, raw: ReturnType<typeof createDb>;
beforeAll(async () => {
  pg = await startTestPostgres();
  raw = createDb(pg.url, 3);
  await migrateThrough(pg.url, "0276");
  await sql`
 INSERT INTO capybara.orgs(id,slug,name) VALUES ('o','one','One'),('erase','erase','Erase');
 INSERT INTO capybara.accounts(id,display_name) VALUES ('a','Alice');
 INSERT INTO capybara.devices(id,org_id,owner_kind,owner_account_id,provider)
 VALUES ('d','o','personal','a','device-local'),('remove','erase','personal','a','device-local');
 INSERT INTO capybara.device_machines(org_id,device_id,account_id,credential_hash,name,os,arch)
 VALUES ('o','d','a','hash','Test','linux','arm64');
 INSERT INTO capybara.device_work_bindings(id,org_id,device_id,account_id,instance_id,tag,required_scope,status)
 VALUES ('tag','o','d','a','instance','lost','{}','stopping'),('erase-tag','erase','remove','a','i','erase','{}','running');
 INSERT INTO capybara.device_work_bindings(id,org_id,device_id,account_id,instance_id,service,placement_id,tree_id,required_scope,status)
 VALUES ('tree','o','d','a','instance','local-agents.agents','old','tree','{}','running');
 INSERT INTO capybara.device_work_dependencies(org_id,binding_id,authority_kind,authority_id,revision,required_scope)
 VALUES ('o','tag','outside','old',1,'{}');
 `.execute(raw);
  await migrateThrough(pg.url, "0277");
});
afterAll(async () => {
  await raw?.destroy();
  await pg?.stop();
});
it("preserves only uncertain identities and allows owner retirement without changing the current enrollment", () =>
  withOrgScope("o", async () => {
    const tx = new TransactionHost(raw, createLogger("error")),
      db = new KernelDb(raw, tx);
    const who = { orgId: "o", deviceId: "d", accountId: "a" };
    const debts = () =>
      db
        .selectFrom("device_enrollment_debts")
        .select(["id", "machine_id", "boot_id", "tag", "tree_id"])
        .where("org_id", "=", "o")
        .orderBy("id")
        .execute();
    expect(await debts()).toEqual([
      { id: "tag", machine_id: UNKNOWN_ENROLLMENT, boot_id: null, tag: "lost", tree_id: null },
      { id: "tree", machine_id: UNKNOWN_ENROLLMENT, boot_id: null, tag: null, tree_id: "tree" },
    ]);
    expect(
      await db
        .selectFrom("device_work_dependencies")
        .select("binding_id")
        .where("org_id", "=", "o")
        .execute(),
    ).toEqual([]);
    expect(
      await db.selectFrom("device_work_bindings").select("id").where("org_id", "=", "o").execute(),
    ).toEqual([]);
    const live = () =>
      db
        .selectFrom("device_machines")
        .select(["id", "debt_key_unavailable", "revoked_at"])
        .where("org_id", "=", "o")
        .executeTakeFirstOrThrow();
    const current = await live();
    expect(current).toMatchObject({ debt_key_unavailable: false, revoked_at: null });
    expect(
      await tx.run(() =>
        snapshotDebt(db.db, {
          ...who,
          machineId: UNKNOWN_ENROLLMENT,
          newMachineId: current.id,
          currentBootId: randomUUID(),
          attempt: randomUUID(),
          maxFrameBytes: 65536,
        }),
      ),
    ).toBeUndefined();
    expect(
      await tx.run(() =>
        settleHostDebt(db.db, {
          ...who,
          machineId: UNKNOWN_ENROLLMENT,
          placementId: "old",
          service: "local-agents.agents",
        }),
      ),
    ).toBe(false);
    const ceilings = ceilingWritesOver({ db, txHost: tx });
    const owners = new OwnerLock(
      {} as never,
      db,
      tx,
      { lockAndAuthorize: async () => {} } as never,
      ceilings,
    );
    const decisions = new OwnerDecisions(
      db,
      tx,
      owners,
      ceilings,
      {} as never,
      {} as never,
      {} as never,
    );
    const retirement = (await decisions.list(who)).retirement;
    if (!retirement) throw Error("Missing owner decision");
    expect(retirement.machineId).toBeNull();
    await expect(decisions.retire(who, { ...retirement, fence: "wrong" })).rejects.toThrow();
    expect(await debts()).toHaveLength(2);
    expect(await decisions.retire(who, retirement)).toEqual({
      outcome: "owner_acknowledged_uncertain",
    });
    expect(await debts()).toEqual([]);
    expect(await live()).toEqual(current);
  }));
it("protects direct device deletion while allowing an org cascade with outstanding debt", async () => {
  await expect(
    sql`DELETE FROM capybara.devices WHERE org_id='erase' AND id='remove'`.execute(raw),
  ).rejects.toMatchObject({ code: "23503" });
  expect(
    (await sql`DELETE FROM capybara.orgs WHERE id='erase' RETURNING id`.execute(raw)).rows,
  ).toHaveLength(1);
  expect(
    (await sql`SELECT id FROM capybara.device_enrollment_debts WHERE org_id='erase'`.execute(raw))
      .rows,
  ).toEqual([]);
});
