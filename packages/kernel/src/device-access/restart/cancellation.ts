import { sql } from "kysely";
import { LOCAL_SERVICE } from "../host-decisions.js";
import type { RestartProjectionHost } from "./locked.js";
import { type RestartLink, restartClock } from "./probe.js";

// An abandonment is terminal and immutable. Never substitute a new scope
// reconstructed from today's work, or treat a successful send as a receipt.
export async function readRestartCancellation(
  host: RestartProjectionHost,
  link: RestartLink,
  snapshotId: string,
  pin: string,
  epoch: string,
) {
  if (!link.negotiated || !(await link.current())) return;
  const { orgId, deviceId, accountId, machineId, connectionId } = link;
  const db = host.db.db;
  const row = await db
    .selectFrom("device_restart_attempts as a")
    .innerJoin("device_restart_cursors as c", (j) =>
      j
        .onRef("c.org_id", "=", "a.org_id")
        .onRef("c.device_id", "=", "a.device_id")
        .onRef("c.account_id", "=", "a.account_id")
        .onRef("c.machine_id", "=", "a.machine_id")
        .onRef("c.service", "=", "a.service")
        .onRef("c.high_water", ">=", "a.sequence"),
    )
    .select(["a.sequence", "a.created_at", "a.expires_at", "a.scope_digest"])
    .where("a.org_id", "=", orgId)
    .where("c.org_id", "=", orgId)
    .where("a.account_id", "=", accountId)
    .where("a.device_id", "=", deviceId)
    .where("a.machine_id", "=", machineId)
    .where("a.service", "=", LOCAL_SERVICE)
    .where("a.snapshot_id", "=", snapshotId)
    .where("a.phase", "=", "abandoned")
    .where("a.decision_id", "is", null)
    .where("a.pin", "=", pin)
    .where("a.epoch", "=", epoch)
    .where(sql<boolean>`(a.observed_boot_id is null or a.observed_boot_id=${link.bootId}::uuid)`)
    .forShare()
    .executeTakeFirst();
  if (!row || !(await link.current())) return;
  const now = await restartClock(db);
  const expiresAt = row.expires_at.getTime();
  if (now < row.created_at.getTime() || now >= expiresAt) return;
  return {
    frame: {
      type: "restart.cancel" as const,
      connectionId,
      machineId,
      scope: {
        orgId,
        deviceId,
        ownerId: accountId,
        snapshotId,
        sequence: Number(row.sequence),
        epoch,
        scopeDigest: row.scope_digest,
        expiresAt,
      },
    },
    remaining: Math.min(15000, expiresAt - now),
  };
}
