import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { startTestPostgres } from "@capybara-hq/testing";
import { type Insertable, sql } from "kysely";
import { afterAll, beforeAll, beforeEach, expect } from "vitest";
import { kernelDb, type RestartWork } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { restartHistory } from "../../src/erasure/restart-history.js";
import { migrateThrough } from "./migrate-through.js";

export let db: ReturnType<typeof createDb>;

async function upgrade(
  file: "0317_device_restart" | "0320_device_restart_fence" = "0317_device_restart",
) {
  const migration = await readFile(
    new URL(`../../src/migrations/${file}.sql`, import.meta.url),
    "utf8",
  );
  await sql.raw(`SET LOCAL search_path TO capybara, public; ${migration}`).execute(db);
}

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
type Phase = "prepare" | "observe" | "confirm" | "deliver" | "finish";
type Outcome = "proof" | "progress" | "complete" | "finished";
// Simulate the verified result only. No credentials, proof generation or live traffic.
async function verify(
  phase: Phase,
  issued: number,
  outcome: Outcome = "proof",
  attempt = randomUUID(),
) {
  await openLease(phase, issued, attempt);
  await closeLease(attempt, issued, outcome);
}
async function openLease(phase: Phase, issued: number, attempt = randomUUID()) {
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
  return attempt;
}
async function closeLease(attempt: string, issued: number, outcome: Outcome | null) {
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

export function restartFixture(version: "0317" | "0320") {
  let pg: Awaited<ReturnType<typeof startTestPostgres>>;
  beforeAll(async () => {
    pg = await startTestPostgres();
    await migrateThrough(pg.url, version === "0317" ? "0316" : version);
    db = createDb(pg.url, version === "0317" ? 1 : 2);
    await sql`
    INSERT INTO capybara.orgs (id,slug,name) VALUES ('one','one','One'),('two','two','Two');
    INSERT INTO capybara.accounts (id,display_name) VALUES ('a','Alice'),('b','Bob');
    INSERT INTO capybara.devices (id,org_id,owner_kind,owner_account_id)
      VALUES ('dev','one','personal','a'),('other','two','personal','b');
    INSERT INTO capybara.device_machines (org_id,device_id,account_id,credential_hash,name,os,arch)
      VALUES ('one','dev','a','hash','Test','darwin','arm64');
  `.execute(db);
    if (version === "0317") await upgrade();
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
}
export {
  at,
  begin,
  closeLease,
  commit,
  connection,
  consume,
  decision,
  deliver,
  done,
  enrollment,
  finish,
  issue,
  observe,
  observed,
  openLease,
  receipt,
  review,
  scope,
  snapshot,
  update,
  upgrade,
  verify,
  work,
};
