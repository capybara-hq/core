import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { startTestPostgres } from "@capybara-hq/testing";
import { type Insertable, sql } from "kysely";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { kernelDb, type RestartWork } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { orgCatalogDrift } from "../../src/erasure/org-catalog.js";
import {
  eraseHistoricalRestartBatch,
  restartBlocker,
  restartHistory,
} from "../../src/erasure/restart-history.js";
import { migrateThrough } from "./migrate-through.js";

let pg: Awaited<ReturnType<typeof startTestPostgres>>, db: ReturnType<typeof createDb>;

async function upgrade() {
  const migration = await readFile(
    new URL("../../src/migrations/0317_device_restart.sql", import.meta.url),
    "utf8",
  );
  await sql.raw(`SET LOCAL search_path TO capybara, public; ${migration}`).execute(db);
}

beforeAll(async () => {
  pg = await startTestPostgres();
  await migrateThrough(pg.url, "0316");
  db = createDb(pg.url, 1);
  await sql`
    INSERT INTO capybara.orgs (id,slug,name) VALUES ('one','one','One'),('two','two','Two');
    INSERT INTO capybara.accounts (id,display_name) VALUES ('a','Alice'),('b','Bob');
    INSERT INTO capybara.devices (id,org_id,owner_kind,owner_account_id)
      VALUES ('dev','one','personal','a'),('other','two','personal','b');
    INSERT INTO capybara.device_machines (org_id,device_id,account_id,credential_hash,name,os,arch)
      VALUES ('one','dev','a','hash','Test','darwin','arm64');
  `.execute(db);
  await upgrade();
  expect((await sql`SELECT FROM capybara.device_restart_cursors`.execute(db)).rows).toEqual([]);
  const rows = await kernelDb(db)
    .selectFrom("device_machines")
    .select("id")
    .executeTakeFirstOrThrow();
  enrollment.machine_id = rows.id;
});
afterAll(async () => {
  await db?.destroy();
  await pg?.stop();
});

it("includes the exact storage schema in the erasure inventory", async () => {
  expect(await orgCatalogDrift(kernelDb(db))).toBeUndefined();
});

const owner = { org_id: "one", account_id: "a", device_id: "dev" };
const enrollment = { ...owner, machine_id: "", service: "local-agents.agents" as const };
const snapshot = { ...owner, snapshot_id: randomUUID() };
const observed = randomUUID(),
  connection = randomUUID(),
  review = randomUUID(),
  decision = randomUUID();
const hash = "b".repeat(64);
const start = Date.UTC(2026, 1, 1);
const at = (seconds: number) => new Date(start + seconds * 1000);
const scope = {
  boot_id: randomUUID(),
  pin: hash,
  epoch: "epoch",
  placement_id: "placement",
  generation: 1,
  digest: `sha256:${hash}`,
  entry: "bin/service.js",
  seal_digest: hash,
  scope_digest: hash,
  created_at: at(0),
  expires_at: at(86400),
  tree_count: 2,
  authority_generation: 1,
  phase: "collecting" as const,
};
function begin(sequence = 1, id: string = snapshot.snapshot_id) {
  return kernelDb(db)
    .insertInto("device_restart_attempts")
    .values({ ...enrollment, ...scope, snapshot_id: id, sequence })
    .execute();
}
function work(n: number, override: Partial<Insertable<RestartWork>> = {}) {
  return kernelDb(db)
    .insertInto("device_restart_work")
    .values({
      ...snapshot,
      ordinal: n,
      tree_id: `t${n}`,
      instance_id: "instance",
      binding_id: `b${n}`,
      binding_revision: 2,
      conversation_id: `c${n}`,
      start_id: `s${n}`,
      dispatched_at: at(-1),
      decision_digest: hash,
      launch_digest: hash,
      mode_id: "mode",
      mode_revision: 1,
      host_consent_id: "host",
      host_consent_revision: 1,
      service_consent_id: "service",
      service_consent_revision: 1,
      ...override,
    })
    .execute();
}
function update() {
  return kernelDb(db)
    .updateTable("device_restart_attempts")
    .where("org_id", "=", "one")
    .where("snapshot_id", "=", snapshot.snapshot_id);
}
const delivery = randomUUID();
// Simulate the verified result only. No credentials, proof generation or live traffic.
async function verify(
  phase: "prepare" | "observe" | "confirm" | "deliver" | "finish",
  issued: number,
  outcome: "proof" | "progress" | "complete" | "finished" = "proof",
  attempt = randomUUID(),
) {
  const committed = phase === "deliver" || phase === "finish";
  await kernelDb(db)
    .insertInto("device_restart_challenges")
    .values({
      ...snapshot,
      attempt,
      phase,
      nonce: randomUUID(),
      connection_id: connection,
      observed_boot_id: phase === "prepare" ? null : observed,
      review_id: phase === "confirm" ? review : null,
      decision_id: committed ? decision : null,
      issued_at: at(issued),
      deadline: at(issued + 15),
    })
    .execute();
  await kernelDb(db)
    .updateTable("device_restart_challenges")
    .set({ verified_outcome: outcome, closed_at: at(issued) })
    .where("org_id", "=", "one")
    .where("attempt", "=", attempt)
    .execute();
}

async function observe() {
  await begin();
  await work(1);
  await work(2);
  await update().set({ phase: "preparing" }).execute();
  await verify("prepare", 0);
  await update().set({ phase: "prepared", observed_boot_id: observed }).execute();
  await verify("observe", 1);
  await update().set({ phase: "observed" }).execute();
}
function issue(boot = observed, seconds = 302, id: string = review, issued = 2) {
  return kernelDb(db)
    .insertInto("device_restart_reviews")
    .values({
      ...snapshot,
      observed_boot_id: boot,
      connection_id: connection,
      session_hash: hash,
      review_id: id,
      issued_at: at(issued),
      deadline: at(seconds),
    })
    .execute();
}
function consume(seconds = 3) {
  return kernelDb(db)
    .updateTable("device_restart_reviews")
    .set({ consumed_at: at(seconds) })
    .where("org_id", "=", "one")
    .where("review_id", "=", review)
    .execute();
}
function commit(id: string = review) {
  return update()
    .set({ phase: "delivering", decision_id: decision, review_id: id, committed_at: at(4) })
    .execute();
}
async function deliver() {
  await observe();
  await issue();
  await consume();
  await verify("confirm", 3);
  await commit();
  await verify("deliver", 90000, "progress", delivery);
}
function receipt(n: number, id: string = decision) {
  return kernelDb(db)
    .insertInto("device_restart_receipts")
    .values({
      ...snapshot,
      decision_id: id,
      tree_id: `t${n}`,
      attempt: delivery,
      acknowledged_at: at(90000),
    })
    .execute();
}
const finish = () =>
  update()
    .set({ phase: "finishing", journal_complete_at: at(90001) })
    .execute();
const done = () =>
  update()
    .set({ phase: "finished", finished_at: at(90002) })
    .execute();

beforeEach(async () => {
  const tables = restartHistory.map(([table]) => sql.id("capybara", table));
  await sql`TRUNCATE ${sql.join(tables)}`.execute(db);
  await kernelDb(db)
    .updateTable("device_machines")
    .set({ revoked_at: null })
    .where("org_id", "=", "one")
    .execute();
  await kernelDb(db).insertInto("device_restart_cursors").values(enrollment).execute();
});

const reject = (promise: Promise<unknown>, code = "23514") =>
  expect(promise).rejects.toMatchObject({ code });

it("pins the original enrollment, permits one active snapshot and retains the sequence after expiry", async () => {
  await sql`UPDATE capybara.device_machines SET revoked_at=now()`.execute(db);
  await sql`DELETE FROM capybara.device_restart_cursors`.execute(db);
  await sql`UPDATE capybara.device_machines SET revoked_at=NULL`.execute(db);
  for (const mismatch of [{ account_id: "b" }, { org_id: "two" }, { device_id: "other" }]) {
    await reject(
      kernelDb(db)
        .insertInto("device_restart_cursors")
        .values({ ...enrollment, ...mismatch })
        .execute(),
      "23503",
    );
  }
  await kernelDb(db).insertInto("device_restart_cursors").values(enrollment).execute();
  await begin();
  await upgrade();
  await reject(begin(2, randomUUID()), "23505");
  await reject(
    update()
      .set({ pin: "a".repeat(64) })
      .execute(),
  );
  await reject(update().set({ phase: "observed", observed_boot_id: observed }).execute());
  await update().set({ phase: "expired" }).execute();
  await sql`DELETE FROM capybara.device_restart_attempts`.execute(db);
  await reject(sql`UPDATE capybara.device_restart_cursors SET high_water=0`.execute(db));
  await reject(sql`DELETE FROM capybara.device_restart_cursors`.execute(db));
  await reject(begin(1, randomUUID()));
  await begin(2);
  await update().set({ phase: "abandoned" }).execute();
  await begin(3, randomUUID());
  await sql`UPDATE capybara.device_restart_cursors SET authority_generation=2`.execute(db);
  await reject(sql`UPDATE capybara.device_restart_cursors SET authority_generation=1`.execute(db));
});

it("seals only complete work and rejects duplicate launch, binding, conversation and tree identities", async () => {
  await begin();
  await work(1);
  await reject(update().set({ phase: "preparing" }).execute());
  await reject(work(3));
  for (const override of [
    { tree_id: "t1" },
    { binding_id: "b1" },
    { conversation_id: "c1" },
    { start_id: "s1" },
  ]) {
    await reject(work(2, override), "23505");
  }
  await reject(work(2, { account_id: "b" }), "23503");
  await work(2);
  await update().set({ phase: "preparing" }).execute();
  await reject(sql`UPDATE capybara.device_restart_work SET binding_revision=3`.execute(db));
  await reject(sql`DELETE FROM capybara.device_restart_work`.execute(db));
  await reject(update().set({ phase: "prepared" }).execute());
  await verify("prepare", 0);
  await reject(update().set({ phase: "prepared", observed_boot_id: scope.boot_id }).execute());
  await reject(
    update()
      .set({ phase: "prepared", observed_boot_id: "11111111-1111-1111-8111-111111111111" })
      .execute(),
  );
});

it("limits reviews to the observed boot, owner and lifetime and consumes them once", async () => {
  await observe();
  await reject(issue(scope.boot_id));
  await reject(issue(observed, 303));
  await issue();
  await reject(issue(observed, 302, randomUUID()), "23505");
  await reject(commit());
  await reject(consume(302));
  await consume();
  await reject(consume());
  await reject(commit());
  await verify("confirm", 3);
  await reject(commit(randomUUID()));
  await sql`UPDATE capybara.device_restart_reviews SET invalidated_at=consumed_at`.execute(db);
  await reject(commit());
  await reject(sql`UPDATE capybara.device_restart_reviews SET invalidated_at=NULL`.execute(db));
  await reject(issue(observed, 302, randomUUID()));
});

it("requires an observation strictly after cancellation to open a replacement review", async () => {
  await observe();
  await issue();
  const replacement = randomUUID();
  const reopen = () => issue(observed, 305, replacement, 5);
  const reviews = kernelDb(db);
  await reviews
    .updateTable("device_restart_reviews")
    .set({ invalidated_at: at(3) })
    .where("org_id", "=", "one")
    .where("review_id", "=", review)
    .executeTakeFirstOrThrow();

  await reject(reopen());
  await verify("observe", 3);
  await reject(reopen());
  await verify("observe", 4);
  await reopen();
  expect(
    await reviews
      .selectFrom("device_restart_reviews")
      .select(["review_id", "issued_at", "invalidated_at"])
      .where("org_id", "=", "one")
      .where("snapshot_id", "=", snapshot.snapshot_id)
      .orderBy("issued_at")
      .execute(),
  ).toEqual([
    { review_id: review, issued_at: at(2), invalidated_at: at(3) },
    { review_id: replacement, issued_at: at(5), invalidated_at: null },
  ]);
});

function challenge(seconds: number, nonce: string, connectionId: string = connection) {
  return kernelDb(db)
    .insertInto("device_restart_challenges")
    .values({
      ...snapshot,
      attempt: randomUUID(),
      phase: "confirm",
      review_id: review,
      nonce,
      observed_boot_id: observed,
      connection_id: connectionId,
      issued_at: at(3),
      deadline: at(seconds),
    })
    .execute();
}

it("binds a current lease to a consumed review and prevents nonce replay", async () => {
  await observe();
  await issue();
  const nonce = randomUUID();
  await reject(challenge(18, nonce));
  await consume();
  await reject(challenge(19, nonce));
  await reject(challenge(18, nonce, randomUUID()));
  await challenge(18, nonce);
  await reject(challenge(18, randomUUID()), "23505");
  const close = (seconds: number) =>
    kernelDb(db)
      .updateTable("device_restart_challenges")
      .set({ verified_outcome: "proof", closed_at: at(seconds) })
      .where("nonce", "=", nonce)
      .execute();
  await reject(close(18));
  await close(4);
  await reject(close(4));
  await reject(challenge(18, nonce), "23505");
});

it("retains committed delivery after expiry and requires the exact decision, all trees and the journal finish", async () => {
  await deliver();
  await reject(update().set({ phase: "abandoned" }).execute());
  await reject(update().set({ decision_id: randomUUID() }).execute());
  await reject(begin(2, randomUUID()), "23505");
  await reject(receipt(1, randomUUID()), "23503");
  await reject(receipt(3), "23503");
  await receipt(1);
  await reject(receipt(1), "23505");
  await reject(finish());
  await reject(sql`DELETE FROM capybara.device_restart_receipts`.execute(db));
  await receipt(2);
  await reject(done());
  await reject(finish());
  await verify("deliver", 90001, "complete");
  await finish();
  await reject(
    update()
      .set({ phase: "finished", finished_at: at(90002), journal_complete_at: at(90002) })
      .execute(),
  );
  await reject(done());
  await verify("finish", 90002, "finished");
  await done();
  await reject(done());
  await begin(2, randomUUID());
});

it("protects the enrollment and the whole delivery from partial historical erasure", async () => {
  await deliver();
  await receipt(1);
  const h = kernelDb(db);
  const erase = () => eraseHistoricalRestartBatch(h, "one", "a", enrollment.machine_id);
  await sql`UPDATE capybara.device_machines SET revoked_at=now()`.execute(db);
  await reject(sql`DELETE FROM capybara.device_machines`.execute(db), "23503");
  expect(await restartBlocker(h, "two")).toBeUndefined();
  expect(await restartBlocker(h, "one", "b")).toBeUndefined();
  expect(await restartBlocker(h, "one")).toBe("restart-delivery");
  expect(await erase()).toEqual({ blocked: "restart-delivery" });
  await receipt(2);
  await verify("deliver", 90001, "complete");
  await finish();
  expect(await erase()).toEqual({ blocked: "restart-delivery" });
  await reject(done());
  await verify("finish", 90002, "finished");
  await done();
  for (const [table] of restartHistory) {
    expect(await erase()).toBe(true);
    expect(await h.selectFrom(table).select("device_id").execute()).toEqual([]);
  }
  expect(await erase()).toBe(false);
});

it("enforces all six org policies for an unprivileged role with no public data access", async () => {
  await deliver();
  await receipt(1);
  const tables = restartHistory.map(([table]) => sql.id("capybara", table));
  const role = sql.id(`restart_${randomUUID()}`);
  await expect(
    db.transaction().execute(async (tx) => {
      await sql`CREATE ROLE ${role} NOSUPERUSER NOBYPASSRLS`.execute(tx);
      await sql`GRANT USAGE ON SCHEMA capybara TO ${role}`.execute(tx);
      const checks = await sql<{ name: string }>`SELECT relname AS name FROM pg_class
      WHERE relnamespace='capybara'::regnamespace AND relname LIKE 'device_restart_%' AND relkind='r'
      AND relrowsecurity AND relforcerowsecurity
      AND NOT has_table_privilege('public',oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE')`.execute(tx);
      expect(checks.rows.map((r) => r.name).sort()).toEqual(
        restartHistory.map(([table]) => table).sort(),
      );
      await sql`GRANT SELECT, INSERT, UPDATE ON ${sql.join(tables)} TO ${role}`.execute(tx);
      await sql`SET LOCAL ROLE ${role}`.execute(tx);
      await sql`SET LOCAL capybara.rls='enforce'; SET LOCAL capybara.scope='org'; SET LOCAL capybara.org_id='two'`.execute(
        tx,
      );
      for (const table of tables)
        expect((await sql`SELECT FROM ${table}`.execute(tx)).rows).toHaveLength(0);
      await sql`SET LOCAL capybara.org_id='one'`.execute(tx);
      for (const table of tables)
        expect((await sql`SELECT FROM ${table}`.execute(tx)).rows.length).toBeGreaterThan(0);
      await kernelDb(tx)
        .insertInto("device_restart_cursors")
        .values({ ...enrollment, org_id: "two" })
        .execute();
    }),
  ).rejects.toMatchObject({ code: "42501" });
});
