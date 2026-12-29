import { sql } from "kysely";

import type { DeviceOwner } from "../../devices/owner-consent.js";
import { currentScope } from "../../infra/database/org-scope.js";
import { assertInTransaction } from "../../infra/database/transaction-guard.js";
import { LOCAL_SERVICE } from "../host-decisions.js";
import { type RestartProjectionHost, readLockedRestartProjection } from "./locked.js";

/**
 * Run in a fresh transaction after cursor provisioning. An older writer
 * may have already run its last trigger without seeing the new cursor.
 * Acquire our xid only AFTER seeing the committed cursor. Any writer
 * that already mutated a source must have acquired its xid before ours.
 * Never wait for such writers while holding the authority locks.
 */
export async function markRestartVisibility(host: RestartProjectionHost, owner: DeviceOwner) {
  const db = host.db.db;
  assertInTransaction(db, "Restart visibility");
  const scope = currentScope();
  if (scope?.kind !== "org" || scope.orgId !== owner.orgId) return false;
  const visible = await db
    .selectFrom("device_restart_cursors")
    .select("machine_id")
    .where("org_id", "=", owner.orgId)
    .where("device_id", "=", owner.deviceId)
    .where("account_id", "=", owner.accountId)
    .where("service", "=", LOCAL_SERVICE)
    .where(sql<boolean>`pg_current_xact_id_if_assigned() IS NULL`)
    .execute();
  if (!visible.length) return false;
  const p = await readLockedRestartProjection(host, owner);
  if (!p || !visible.some((row) => row.machine_id === p.enrollment.machineId)) return false;
  await db
    .updateTable("device_restart_cursors")
    .set({ writer_horizon: sql<string>`pg_current_xact_id()::text::bigint` })
    .where("org_id", "=", owner.orgId)
    .where("machine_id", "=", p.enrollment.machineId)
    .where("service", "=", LOCAL_SERVICE)
    .where("writer_horizon", "is", null)
    .execute();
  return true;
}
