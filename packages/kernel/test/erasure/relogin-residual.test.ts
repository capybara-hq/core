import { randomBytes, randomUUID } from "node:crypto";
import { startTestPostgres } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { type KernelSchemaDb, kernelDb } from "../../src/db/kernel-schema.js";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import { accountResidual } from "../../src/erasure/account-batches.js";
import { ReloginResidual } from "../../src/erasure/relogin-residual.js";
import { sha256Hex } from "../../src/identity/hash.js";
import { asPlatform } from "../../src/infra/database/org-scope.js";
import { KERNEL_MIGRATIONS_DIR } from "../../src/kernel.js";
import { handlesFor } from "../helpers/identity.js";

let server: Awaited<ReturnType<typeof startTestPostgres>>;
let pool: ReturnType<typeof createDb>;
beforeAll(async () => {
  server = await startTestPostgres();
  await migrate(server.url, { schema: "capybara", dir: KERNEL_MIGRATIONS_DIR });
  pool = createDb(server.url, 2);
});
// The tool is deployment-wide, so every case starts and ends with no decisions of any case.
const clearDecisions = () => kernelDb(pool).deleteFrom("device_relogin").execute();
beforeEach(clearDecisions);
afterAll(async () => {
  await clearDecisions();
  await pool?.destroy();
  await server?.stop();
});

const RESIDUAL = "account-reference-device_relogin";
type Outcome = "pending" | "cancelled" | "committed";

async function decide(
  db: KernelSchemaDb,
  row: {
    orgId: string;
    deviceId: string;
    outcome: Outcome;
    accountId?: string;
    predecessorId?: string;
  },
) {
  const hash = sha256Hex(`cap_dev_${randomBytes(32).toString("base64url")}`);
  const pending = row.outcome === "pending";
  await db
    .insertInto("device_relogin")
    .values({
      candidate_hash: hash,
      code_hash: sha256Hex(randomUUID()),
      org_id: row.orgId,
      device_id: row.deviceId,
      predecessor_id: row.predecessorId ?? randomUUID(),
      successor_id: row.outcome === "committed" ? randomUUID() : null,
      outcome: row.outcome,
      account_id: pending ? (row.accountId ?? null) : null,
      session_id: pending ? randomUUID() : null,
      provider: pending ? "device-local" : null,
      machine: pending ? JSON.stringify({ name: "Laptop" }) : null,
      expires_at: pending ? new Date(Date.now() + 3_600_000) : null,
    })
    .execute();
  return hash;
}

async function fixture(name: string) {
  const db = kernelDb(pool);
  const orgId = `rr-${name}`;
  const subject = `rr-${name}-subject`;
  await db.insertInto("orgs").values({ id: orgId, slug: orgId, name }).execute();
  await db
    .insertInto("accounts")
    .values({ id: subject, display_name: "Subject", status: "disabled", erasure_requested: true })
    .execute();
  return { db, orgId, subject };
}

const tool = () => {
  const h = handlesFor(pool);
  return new ReloginResidual(h.db, h.txHost);
};
const residualOf = (accountId: string) =>
  asPlatform("Verify account cleanup", () => accountResidual(kernelDb(pool), accountId));
const left = async (orgId: string) =>
  (
    await kernelDb(pool)
      .selectFrom("device_relogin")
      .select("candidate_hash")
      .where("org_id", "=", orgId)
      .orderBy("candidate_hash")
      .execute()
  ).map((r) => r.candidate_hash);
const audits = async (orgId: string) =>
  (
    await kernelDb(pool)
      .selectFrom("audit_events")
      .select("detail")
      .where("action", "=", "device.relogin_residual_erased")
      .execute()
  ).filter((e) => (e.detail as { orgs: string[] }).orgs.includes(orgId));

it("lists in a dry run, then erases the orphans so account erasure can finish", async () => {
  const { db, orgId, subject } = await fixture("orphans");
  const orphans = [
    await decide(db, { orgId, deviceId: "rr-gone-1", outcome: "cancelled" }),
    await decide(db, { orgId, deviceId: "rr-gone-2", outcome: "committed" }),
  ];
  expect(await residualOf(subject)).toBe(RESIDUAL);

  const dry = await tool().run({ apply: false });
  expect(dry).toMatchObject({ found: 2, erased: 0, conflicts: 0, attributable: 0, gone: 0 });
  expect(dry.rows.map((r) => r.deviceId).sort()).toEqual(["rr-gone-1", "rr-gone-2"]);
  expect(await left(orgId)).toEqual([...orphans].sort());
  expect(await residualOf(subject)).toBe(RESIDUAL);
  expect(await audits(orgId)).toEqual([]);

  await expect(tool().run({ apply: true })).rejects.toThrow("needs a reason");
  expect(await left(orgId)).toHaveLength(2);

  const done = await tool().run({ apply: true, reason: "Gate 1C orphan rows" });
  expect(done).toMatchObject({ found: 2, erased: 2, conflicts: 0, attributable: 0, gone: 0 });
  expect(await left(orgId)).toEqual([]);
  expect(await residualOf(subject)).toBeUndefined();
  const [event, ...more] = await audits(orgId);
  expect(more).toEqual([]);
  expect(event?.detail).toEqual({
    reason: "Gate 1C orphan rows",
    erased: 2,
    orgs: [orgId],
    via: "cli",
  });
  expect(JSON.stringify(event)).not.toContain(orphans[0]);
});

it("never touches attributable rows or pending decisions", async () => {
  const { db, orgId } = await fixture("kept");
  const other = "rr-kept-owner";
  await db.insertInto("accounts").values({ id: other, display_name: "Owner" }).execute();
  await db
    .insertInto("devices")
    .values([
      { id: "rr-kept-live", org_id: orgId, owner_kind: "personal", owner_account_id: other },
      {
        id: "rr-kept-soft",
        org_id: orgId,
        owner_kind: "personal",
        owner_account_id: other,
        deleted_at: new Date(),
        files_destroyed_at: new Date(),
      },
    ])
    .execute();
  const kept = [
    await decide(db, { orgId, deviceId: "rr-kept-live", outcome: "committed" }),
    await decide(db, { orgId, deviceId: "rr-kept-soft", outcome: "cancelled" }),
    await decide(db, { orgId, deviceId: "rr-kept-missing", outcome: "pending", accountId: other }),
  ];
  const before = await db
    .selectFrom("device_relogin")
    .selectAll()
    .orderBy("candidate_hash")
    .execute();
  expect(await tool().run({ apply: false })).toMatchObject({ found: 0 });
  expect(await tool().run({ apply: true, reason: "nothing to do" })).toMatchObject({
    found: 0,
    erased: 0,
  });
  expect(await left(orgId)).toEqual([...kept].sort());
  expect(
    await db.selectFrom("device_relogin").selectAll().orderBy("candidate_hash").execute(),
  ).toEqual(before);
  expect(await audits(orgId)).toEqual([]);
});

it("skips an orphan that became attributable before its locks, and pages past 128", async () => {
  const { db, orgId } = await fixture("late");
  const owner = "rr-late-owner";
  await db.insertInto("accounts").values({ id: owner, display_name: "Owner" }).execute();
  for (let i = 0; i < 130; i++)
    await decide(db, { orgId, deviceId: `rr-late-${i}`, outcome: "cancelled" });
  // Between discovery and locking, the personal device of a first-page orphan appears.
  const service = tool();
  let revived: string | undefined;
  service.seams.afterDiscover = async (page) => {
    if (revived) return;
    revived = page[0]?.device_id;
    await db
      .insertInto("devices")
      .values({
        id: revived as string,
        org_id: orgId,
        owner_kind: "personal",
        owner_account_id: owner,
      })
      .execute();
  };
  const report = await service.run({ apply: true, reason: "late attribution" });
  expect(report).toMatchObject({ found: 130, erased: 129, attributable: 1, gone: 0, conflicts: 0 });
  const rest = await db
    .selectFrom("device_relogin")
    .select("device_id")
    .where("org_id", "=", orgId)
    .execute();
  expect(rest).toEqual([{ device_id: revived }]);
  const events = await audits(orgId);
  expect(events.map((e) => (e.detail as { erased: number }).erased).sort((a, b) => a - b)).toEqual([
    2, 127,
  ]);
});

it("counts a row another process deleted meanwhile as already gone", async () => {
  const { db, orgId } = await fixture("gone");
  const hashes = [
    await decide(db, { orgId, deviceId: "rr-gone-a", outcome: "cancelled" }),
    await decide(db, { orgId, deviceId: "rr-gone-b", outcome: "cancelled" }),
  ];
  const service = tool();
  service.seams.afterDiscover = async () => {
    await db
      .deleteFrom("device_relogin")
      .where("candidate_hash", "=", hashes[0] as string)
      .execute();
  };
  expect(await service.run({ apply: true, reason: "race" })).toMatchObject({
    found: 2,
    erased: 1,
    gone: 1,
    attributable: 0,
  });
});

/** Rows the org purge refuses (device_relogin-ownership) stay, listed and counted. */
async function expectLeftForReview(orgId: string, hashes: string[], reason: string) {
  const dry = await tool().run({ apply: false });
  expect(dry.rows.filter((r) => r.orgId === orgId && r.conflict)).toHaveLength(hashes.length);
  const done = await tool().run({ apply: true, reason });
  expect(done.erased).toBe(0);
  expect(done.conflicts).toBeGreaterThanOrEqual(hashes.length);
  expect(await left(orgId)).toEqual([...hashes].sort());
  expect(await audits(orgId)).toEqual([]);
}

it("leaves rows alone when another decision names the same device", async () => {
  const { db, orgId } = await fixture("shared-device");
  const otherOrg = "rr-shared-device-other";
  await db.insertInto("orgs").values({ id: otherOrg, slug: otherOrg, name: "Other" }).execute();
  const hashes = [
    await decide(db, { orgId, deviceId: "rr-shared", outcome: "cancelled" }),
    await decide(db, { orgId: otherOrg, deviceId: "rr-shared", outcome: "committed" }),
  ];
  await expectLeftForReview(orgId, hashes.slice(0, 1), "shared device");
  expect(await left(otherOrg)).toEqual(hashes.slice(1));
});

it("leaves a row alone when its device id exists in another org", async () => {
  const { db, orgId } = await fixture("device-elsewhere");
  const otherOrg = "rr-device-elsewhere-other";
  const owner = "rr-device-elsewhere-owner";
  await db.insertInto("orgs").values({ id: otherOrg, slug: otherOrg, name: "Other" }).execute();
  await db.insertInto("accounts").values({ id: owner, display_name: "Owner" }).execute();
  await db
    .insertInto("devices")
    .values({
      id: "rr-elsewhere",
      org_id: otherOrg,
      owner_kind: "personal",
      owner_account_id: owner,
    })
    .execute();
  const hash = await decide(db, { orgId, deviceId: "rr-elsewhere", outcome: "cancelled" });
  await expectLeftForReview(orgId, [hash], "device elsewhere");
});

it("leaves a row alone when a machine it names survives under another org", async () => {
  const { db, orgId } = await fixture("machine-elsewhere");
  const otherOrg = "rr-machine-elsewhere-other";
  const owner = "rr-machine-elsewhere-owner";
  await db.insertInto("orgs").values({ id: otherOrg, slug: otherOrg, name: "Other" }).execute();
  await db.insertInto("accounts").values({ id: owner, display_name: "Owner" }).execute();
  await db
    .insertInto("devices")
    .values({
      id: "rr-m-device",
      org_id: otherOrg,
      owner_kind: "personal",
      owner_account_id: owner,
    })
    .execute();
  const machine = await db
    .insertInto("device_machines")
    .values({
      org_id: otherOrg,
      device_id: "rr-m-device",
      account_id: owner,
      credential_hash: sha256Hex(randomUUID()),
      name: "Laptop",
      os: "linux",
      arch: "x64",
      revoked_at: new Date(),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const hash = await decide(db, {
    orgId,
    deviceId: "rr-m-gone",
    outcome: "cancelled",
    predecessorId: machine.id,
  });
  await expectLeftForReview(orgId, [hash], "machine elsewhere");
});

it("has no non-personal device row to protect: the schema refuses one", async () => {
  const { db, orgId } = await fixture("nonpersonal");
  await expect(
    sql`INSERT INTO capybara.devices (id, org_id, owner_kind, owner_account_id)
      VALUES ('rr-np', ${orgId}, 'org', 'rr-nonpersonal-subject')`.execute(pool),
  ).rejects.toThrow();
  expect(await db.selectFrom("devices").select("id").where("org_id", "=", orgId).execute()).toEqual(
    [],
  );
});
