import { randomUUID } from "node:crypto";
import { startTestPostgres } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type KernelSchemaDb, kernelDb } from "../../src/db/kernel-schema.js";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import { readRestartEnrollment } from "../../src/device-access/restart/enrollment.js";
import { KERNEL_MIGRATIONS_DIR } from "../../src/kernel.js";
import { seedRestartEnrollment } from "./restart-enrollment-fixture.js";

let pg: Awaited<ReturnType<typeof startTestPostgres>>, db: KernelSchemaDb;
type Seed = Awaited<ReturnType<typeof seedRestartEnrollment>>;
beforeAll(async () => {
  pg = await startTestPostgres();
  await migrate(pg.url, { schema: "capybara", dir: KERNEL_MIGRATIONS_DIR });
  db = kernelDb(createDb(pg.url, 1));
});
afterAll(async () => {
  await db?.destroy();
  await pg?.stop();
});

async function seeded(
  run: (conn: KernelSchemaDb, seed: Seed) => Promise<void>,
  sameDigest = false,
) {
  const rollback = new Error("discard fixture");
  try {
    await db.transaction().execute(async (conn) => {
      await run(conn, await seedRestartEnrollment(conn, sameDigest));
      throw rollback;
    });
  } catch (e) {
    if (e !== rollback) throw e;
  }
}

for (const same of [false, true]) {
  it(`projects the original sealed service after a ${same ? "package revision" : "file digest"} change`, async () => {
    await seeded(async (conn, seed) => {
      const {
        orgId,
        deviceId,
        accountId,
        hostConsentId: _h,
        serviceConsentId: _s,
        ...material
      } = seed;
      const owner = { orgId, deviceId, accountId };
      const evidence = await readRestartEnrollment(conn, owner);
      expect(evidence).toEqual({
        ...material,
        sealDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
      });
      for (const key of ["orgId", "deviceId", "accountId"])
        expect(await readRestartEnrollment(conn, { ...owner, [key]: "foreign" })).toBeUndefined();
      const bootId = randomUUID();
      await sql`UPDATE capybara.device_machines SET boot_id=${bootId},last_seen_at=now(),program_run_id=${randomUUID()}`.execute(
        conn,
      );
      expect(await readRestartEnrollment(conn, owner)).toEqual({ ...evidence, bootId });
    }, same);
  });
}
it("refuses a reservation-only seal even with an unchanged next plan", async () => {
  await seeded(async (conn, seed) => {
    await sql`UPDATE capybara.device_service_placements SET next_spec=jsonb_set(next_spec,'{caller}',spec->'caller')`.execute(
      conn,
    );
    expect(await readRestartEnrollment(conn, seed)).toBeUndefined();
  }, true);
});

it("binds same-file argument changes and ignores the repair timestamp", async () => {
  await seeded(async (conn, seed) => {
    const original = await readRestartEnrollment(conn, seed);
    await sql`UPDATE capybara.device_service_placements SET next_spec=jsonb_set(
      jsonb_set(next_spec,'{caller}',spec->'caller'),'{spec,args}','["--stdio"]')`.execute(conn);
    const changed = await readRestartEnrollment(conn, seed);
    expect(changed).toBeDefined();
    expect(changed?.sealDigest).not.toBe(original?.sealDigest);
    await sql`UPDATE capybara.device_service_placements SET updated_at=clock_timestamp()`.execute(
      conn,
    );
    expect(await readRestartEnrollment(conn, seed)).toEqual(changed);
  }, true);
});

const machine = "UPDATE capybara.device_machines SET ";
const placement = "UPDATE capybara.device_service_placements SET ";
const cases = {
  "missing caller identity": `${placement}next_spec=next_spec #- '{caller,sha256}'`,
  "mistyped original package": `${placement}spec=jsonb_set(spec,'{caller,sha256}','42')`,
  "malformed config identity": `${placement}next_spec=jsonb_set(next_spec #- '{caller,sha256}','{caller,revision}','{}')`,
  "held service despite negative decision":
    "UPDATE capybara.device_owner_consents SET decision=jsonb_set(decision,'{allow}','false') WHERE id='replacement'",
  "stale successor revisions": `${placement}next_spec=jsonb_set(next_spec,'{revisions}','[1,0]')`,
  "pending withdrawal":
    "INSERT INTO capybara.device_withdrawals(org_id,id,scope,provider) VALUES ('o','w','org-provider','device-local')",
  "missing run": `${machine}program_run_id=NULL`,
  "different placement": "UPDATE capybara.device_host_services SET placement_id='other'",
  "removed extension host permission": `${placement}spec=jsonb_set(spec,'{caller,hostServices}','[]')`,
  "invalid host runtime": `${placement}spec=jsonb_set(spec,'{spec,runtime}','"python"')`,

  revocation: `${machine}revoked_at=now()`,
  "sticky key loss": `${machine}debt_key_unavailable=true`,
  "missing pin": `${machine}debt_commitment=NULL`,
  "legacy fence": `${machine}legacy_settlement_fence=gen_random_uuid()`,
  "invalid boot": `${machine}boot_id='deadbeef'`,
  "wrong operating system": `${machine}os='linux'`,
  "ceiling mismatch": `${machine}consent_revision=2`,
  "unresolved reduction": `${machine}pending_ceiling_reductions='[{}]'`,
  "host ceiling disabled": `${machine}consent=jsonb_set(consent,'{hostServices}','false')`,
  "nonlocal provider": "UPDATE capybara.devices SET provider='device-docker'",
  "owner logout": "UPDATE capybara.devices SET logged_out_at=now()",
  "missing membership": "DELETE FROM capybara.memberships",
  "detached debt": `INSERT INTO capybara.device_enrollment_debts (org_id,device_id,account_id,machine_id,epoch,id,tag,instance_id)
 SELECT org_id,device_id,account_id,id,'epoch-1','debt','tag','instance' FROM capybara.device_machines`,
  "pending device handoff": `INSERT INTO capybara.device_relogin (org_id,device_id,candidate_hash,code_hash,predecessor_id,account_id,session_id,provider,machine,expires_at)
 SELECT org_id,device_id,repeat('a',64),repeat('b',64),id,account_id,'session','device-local','{}',now()+interval '1 minute' FROM capybara.device_machines`,
  "missing host row": "DELETE FROM capybara.device_host_services",
  "different installed files": "UPDATE capybara.device_host_services SET digest='other'",
  "ordinary host stop": "UPDATE capybara.device_host_services SET stop_owed_at=now()",
  "host approval missing": "DELETE FROM capybara.device_owner_consents WHERE id='host'",
  "replacement approval missing":
    "DELETE FROM capybara.device_owner_consents WHERE id='replacement'",
  "replacement approval mismatch":
    "UPDATE capybara.device_owner_consents SET files_digest='wrong' WHERE id='replacement'",
  "unsealed service": `${placement}status='ready'`,
  "incomplete seal": `${placement}reservations=1`,
  "missing dispatch": `${placement}install_dispatched_at=NULL`,
  "different machine": `${placement}machine_id=gen_random_uuid()`,
  "wrong epoch": `${placement}epoch='another'`,
  "old plan mismatch": `${placement}spec=jsonb_set(spec,'{spec,files,bin/daemon.js}','"YQ=="')`,
  "wrong service": `${placement}spec=jsonb_set(spec,'{spec,name}','"other"')`,
  "missing successor": `${placement}next_spec=NULL`,
  "wrong successor machine": `${placement}next_spec=jsonb_set(next_spec,'{machineId}','"another"')`,
  "wrong successor revision": `${placement}next_spec=jsonb_set(next_spec,'{ceilingRevision}','2')`,
  "malformed next files": `${placement}next_spec=jsonb_set(next_spec,'{spec,files}','[]')`,
  "unsafe entry": `${placement}next_spec=jsonb_set(next_spec,'{spec,entry}','"../daemon.js"')`,
};
for (const [why, statement] of Object.entries(cases)) {
  it(`refuses ${why}`, async () =>
    seeded(async (conn, seed) => {
      await sql.raw(statement).execute(conn);
      expect(await readRestartEnrollment(conn, seed)).toBeUndefined();
    }));
}
