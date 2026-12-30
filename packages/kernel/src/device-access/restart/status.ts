import { sql } from "kysely";
import type { Principal } from "../../identity/principal.js";
import type { KernelDb } from "../../infra/database/kernel-db.js";
import { LOCAL_SERVICE } from "../host-decisions.js";
import { restartActor } from "./review.js";
import { restartSnapshotPhase } from "./snapshot-material.js";

type Progress =
  | { state: "none" | "unresolved" | "delivering" | "finishing" }
  | {
      state: "preparing" | "preparationRecorded" | "awaitingObservation" | "observationRecorded";
      snapshotId: string;
      expiresAt: number;
    };

// One passive read after SessionOnly and approvals.decide. Never initialize
// authority epochs, contact the gateway or open a review on page load.
// Even a recorded preparation is not permission to recommend a reboot.
export async function readRestartStatus(
  { db }: { db: KernelDb },
  principal: Principal,
  deviceId: string,
): Promise<Progress> {
  const {
    owner: { orgId, accountId },
    sessionId,
  } = restartActor(principal, deviceId);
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
  const phase = restartSnapshotPhase(row, row.currentBoot, row.now.getTime());
  if (!phase) return unresolved;
  if (phase === "delivering" || phase === "finishing") return { state: phase };
  const scope = { snapshotId: row.snapshot_id, expiresAt: row.expires_at.getTime() };
  if (phase === "preparing") return { state: phase, ...scope };
  if (phase === "observed") return { state: "observationRecorded", ...scope };
  return {
    state: row.currentBoot === row.boot_id ? "preparationRecorded" : "awaitingObservation",
    ...scope,
  };
}
