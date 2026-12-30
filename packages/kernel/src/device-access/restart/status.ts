import { sql } from "kysely";
import type { Principal } from "../../identity/principal.js";
import type { KernelDb } from "../../infra/database/kernel-db.js";
import type { TransactionHost } from "../../infra/database/transaction-host.js";
import { LOCAL_SERVICE } from "../host-decisions.js";
import { readRestartEnrollment } from "./enrollment.js";
import { restartActor } from "./review.js";
import { restartSnapshotPhase } from "./snapshot-material.js";
import { readRestartWork } from "./work.js";

type Progress =
  | { state: "none" | "unresolved" | "delivering" | "finishing" }
  | {
      state:
        | "preparing"
        | "preparationRecorded"
        | "awaitingObservation"
        | "observationNeeded"
        | "observationRecorded";
      snapshotId: string;
      expiresAt: number;
    };

// A saved attempt always takes precedence. The fallback only offers an
// explicit check. Never contact a device, initialize authority, or advise a
// reboot from this read. Keep work, consent and any recorded attempt in the
// same snapshot, and return no machine evidence or conversation identifiers.
export async function readRestartStatus(
  { db, transactions }: { db: KernelDb; transactions: TransactionHost },
  principal: Principal,
  deviceId: string,
) {
  const who = restartActor(principal, deviceId);
  return transactions.run(
    async () => {
      const saved = await readSaved(db, who);
      if (saved.state !== "none") return saved;
      const { owner, sessionId } = who;
      const session = await db
        .selectFrom("sessions as s")
        .innerJoin("accounts as u", "u.id", "s.account_id")
        .select("s.expires_at")
        .where("s.id", "=", sessionId)
        .where("s.account_id", "=", owner.accountId)
        .where("s.revoked_at", "is", null)
        .where("s.expires_at", ">", sql<Date>`statement_timestamp()`)
        .where("u.status", "=", "active")
        .where("u.must_change_password", "=", false)
        .executeTakeFirst();
      if (!session) return saved;
      const enrollment = await readRestartEnrollment(db.db, owner);
      if (!enrollment) return saved;
      const work = await readRestartWork(db.db, { ...owner, ...enrollment });
      if (!work?.length) return saved;
      const { now } = await db
        .selectNoFrom(sql<Date>`clock_timestamp()`.as("now"))
        .executeTakeFirstOrThrow();
      if (session.expires_at <= now) return saved;
      return { state: "eligible" as const, count: work.length };
    },
    { accessMode: "read only", isolationLevel: "repeatable read" },
  );
}

async function readSaved(
  db: KernelDb,
  { owner: { orgId, accountId, deviceId }, sessionId }: ReturnType<typeof restartActor>,
): Promise<Progress> {
  const rows = await db
    .selectFrom("device_restart_attempts as a")
    .innerJoin("device_restart_cursors as c", (j) =>
      j
        .onRef("c.org_id", "=", "a.org_id")
        .onRef("c.machine_id", "=", "a.machine_id")
        .onRef("c.service", "=", "a.service"),
    )
    .innerJoin("device_machines as m", (j) =>
      j
        .onRef("m.org_id", "=", "a.org_id")
        .onRef("m.id", "=", "a.machine_id")
        .onRef("m.device_id", "=", "a.device_id")
        .onRef("m.account_id", "=", "a.account_id"),
    )
    .innerJoin("devices as d", (j) =>
      j
        .onRef("d.org_id", "=", "a.org_id")
        .onRef("d.id", "=", "a.device_id")
        .onRef("d.owner_account_id", "=", "a.account_id"),
    )
    .innerJoin("memberships as b", (j) =>
      j.onRef("b.org_id", "=", "a.org_id").onRef("b.account_id", "=", "a.account_id"),
    )
    .innerJoin("accounts as u", "u.id", "a.account_id")
    .innerJoin("sessions as s", "s.account_id", "u.id")
    .select([
      "a.phase",
      "a.snapshot_id",
      "a.expires_at",
      "a.created_at",
      "a.committed_at",
      "a.journal_complete_at",
      "a.decision_id",
      "a.review_id",
      "a.boot_id",
      "a.observed_boot_id",
      "m.boot_id as currentBoot",
    ])
    .select(sql<boolean>`a.sequence>c.boot_changed_through`.as("originalBoot"))
    .select(sql<boolean>`c.authority_generation=a.authority_generation`.as("unchanged"))
    .select(sql<Date>`statement_timestamp()`.as("now"))
    .where("a.org_id", "=", orgId)
    .where("c.org_id", "=", orgId)
    .where("m.org_id", "=", orgId)
    .where("d.org_id", "=", orgId)
    .where("b.org_id", "=", orgId)
    .where("a.device_id", "=", deviceId)
    .where("a.account_id", "=", accountId)
    .where("a.service", "=", LOCAL_SERVICE)
    .whereRef("a.sequence", "=", "c.high_water")
    .where("a.phase", "!=", "finished")
    // After a boot change, abandonment cannot restore eligibility for this
    // placement. Retain the warning only while it still has stops outstanding.
    .where(sql<boolean>`(a.phase NOT IN ('abandoned','expired') OR (
      (a.sequence<=c.boot_changed_through OR a.observed_boot_id IS NOT NULL
        OR a.boot_id::text IS DISTINCT FROM m.boot_id)
      AND EXISTS (SELECT FROM capybara.device_work_bindings pending
        WHERE pending.org_id=a.org_id AND pending.device_id=a.device_id
          AND pending.account_id=a.account_id AND pending.machine_id=a.machine_id
          AND pending.service=a.service AND pending.placement_id=a.placement_id
          AND pending.status='stopping')
    ))`)
    .where("d.owner_kind", "=", "personal")
    .where("d.deleted_at", "is", null)
    .where("m.revoked_at", "is", null)
    .where("u.status", "=", "active")
    .where("u.must_change_password", "=", false)
    .where("s.id", "=", sessionId)
    .where("s.revoked_at", "is", null)
    .where("s.expires_at", ">", sql<Date>`statement_timestamp()`)
    .limit(2)
    .execute();
  const [row] = rows;
  if (!row) return { state: "none" };
  const unresolved = { state: "unresolved" } as const;
  if (rows.length !== 1 || !row.unchanged || !row.currentBoot) return unresolved;
  // Re-offer explicit preparation only. Elapsed time proves no stop.
  // The write must independently validate the locked projection.
  if (
    row.originalBoot &&
    row.currentBoot === row.boot_id &&
    !row.observed_boot_id &&
    (row.phase === "preparing" || row.phase === "prepared") &&
    row.expires_at <= row.now
  )
    return { state: "none" };
  const phase = restartSnapshotPhase(row, row.currentBoot, row.now.getTime());
  if (!phase) return unresolved;
  if (phase === "delivering" || phase === "finishing") return { state: phase };
  const scope = { snapshotId: row.snapshot_id, expiresAt: row.expires_at.getTime() };
  if (phase === "preparing") return { state: phase, ...scope };
  if (phase === "observed") {
    // A cancelled review invalidates the earlier observation. GET never
    // requests another proof, even when the same socket is still connected.
    const invalidated = await db
      .selectFrom("device_restart_reviews as r")
      .select("r.review_id")
      .where("r.org_id", "=", orgId)
      .where("r.snapshot_id", "=", row.snapshot_id)
      .where("r.invalidated_at", "is not", null)
      .where((eb) =>
        eb.not(
          eb.exists(
            eb
              .selectFrom("device_restart_challenges as c")
              .select("c.attempt")
              .where("c.org_id", "=", orgId)
              .whereRef("c.snapshot_id", "=", "r.snapshot_id")
              .where("c.phase", "=", "observe")
              .where("c.verified_outcome", "=", "proof")
              .whereRef("c.issued_at", ">", "r.invalidated_at"),
          ),
        ),
      )
      .executeTakeFirst();
    return { state: invalidated ? "observationNeeded" : "observationRecorded", ...scope };
  }
  return {
    state: row.currentBoot === row.boot_id ? "preparationRecorded" : "awaitingObservation",
    ...scope,
  };
}
