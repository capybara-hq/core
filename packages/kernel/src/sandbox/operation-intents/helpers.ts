import { SandboxScopeDeniedError } from "@capybara-hq/plugin-sdk";
import { sql } from "kysely";
import { STOP_CLAIM_TTL_MS } from "../../background/store.js";
import { trackExec } from "../../devices/grant-exec.js";
import type { KernelDb } from "../../infra/database/kernel-db.js";
import { OPERATION_REVOKE } from "../operation-revoke.js";
import type { OperationIntent, OperationIntentsHost } from "./types.js";

const stopClaimed = sql<boolean>`(stopping_at IS NOT NULL AND stopping_at >= now() - ${STOP_CLAIM_TTL_MS}::integer * interval '1 millisecond')`;

/** A live stop claim, or a recorded cancellation request (it outlives the claim's TTL). */
export const stopRequested = sql<boolean>`(${stopClaimed} OR cancel_requested_at IS NOT NULL)`;

export const denied = (message: string): never => {
  throw new SandboxScopeDeniedError(message);
};

/** All writes after I/O match the original server-selected identity, even after replacement. */
export function exactIntentUpdate(db: KernelDb, row: OperationIntent) {
  return db
    .updateTable("sandbox_operation_intents")
    .where("org_id", "=", row.org_id)
    .where("device_id", "=", row.device_id)
    .where("operation_id", "=", row.operation_id)
    .where("tag", "=", row.tag)
    .where("provider", "=", row.provider)
    .where("execution_id", "=", row.execution_id)
    .where("instance_id", "is not distinct from", row.instance_id)
    .where("instance_created_at", "is not distinct from", row.instance_created_at)
    .where("instance_machine_id", "is not distinct from", row.instance_machine_id);
}

/** Even a revoked enrollment's outstanding upgrade fence blocks the device. */
export async function readEnrollment(
  host: OperationIntentsHost,
  orgId: string,
  deviceId: string,
  admission = true,
): Promise<string | null> {
  const machines = await host.db
    .selectFrom("device_machines")
    .select(["id", "revoked_at", "legacy_settlement_fence"])
    .where("org_id", "=", orgId)
    .where("device_id", "=", deviceId)
    .where((eb) =>
      eb.or([eb("revoked_at", "is", null), eb("legacy_settlement_fence", "is not", null)]),
    )
    .execute();
  if (machines.some((m) => m.legacy_settlement_fence !== null))
    denied("Update and restart capybara-device, or restart your computer.");
  if (admission && machines[0]) {
    const old = await host.db
      .selectFrom("sandbox_operation_intents")
      .select("operation_id")
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .where("state", "=", "revoked")
      .where("revoke_acknowledged", "=", false)
      .where("owner_acknowledged_uncertain", "=", false)
      .where("instance_machine_id", "is not", null)
      .where("instance_machine_id", "!=", machines[0].id)
      .executeTakeFirst();
    if (old)
      denied("Retire unresolved commands on the previous enrollment before using this device");
  }
  return machines[0]?.id ?? null;
}

export async function enqueueStop(
  host: OperationIntentsHost,
  row: OperationIntent,
  reason: string,
): Promise<void> {
  await host.outbox.add({
    queue: "cap-kernel-maintenance",
    name: OPERATION_REVOKE,
    jobId: `${OPERATION_REVOKE}-${row.operation_id}`,
    orgId: row.org_id,
    data: { orgId: row.org_id, operationId: row.operation_id, reason },
  });
}

export async function cancelIntent(
  host: OperationIntentsHost,
  row: OperationIntent,
  reason: string,
  unconfirmedOnly = false,
): Promise<void> {
  const changed = await exactIntentUpdate(host.db, row)
    .set({ state: "revoked", outcome_unknown: true, updated_at: new Date() })
    .where(
      "state",
      "in",
      unconfirmedOnly
        ? ["dispatching", "started-or-unknown"]
        : ["dispatching", "started-or-unknown", "background-running"],
    )
    .executeTakeFirst();
  if (!changed.numUpdatedRows) return;
  await trackExec(host.db.db, row, "stopping");
  if (row.method === "background") {
    await host.db
      .updateTable("background_tasks")
      .set({
        launch_state: "cancel-pending",
        cancel_requested_at: sql`coalesce(cancel_requested_at,now())`,
      })
      .where("org_id", "=", row.org_id)
      .where("device_id", "=", row.device_id)
      .where("operation_id", "=", row.operation_id)
      .where("task_tag", "=", row.tag)
      .where("launch_state", "in", ["acknowledged", "dispatched"])
      .execute();
  }
  await enqueueStop(host, row, reason);
}
