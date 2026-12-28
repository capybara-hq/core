import type { SandboxHandle } from "@capybara-hq/plugin-sdk";
import { sql } from "kysely";
import { OPERATION_REVOKE } from "../operation-revoke.js";
import { denied, exactIntentUpdate, readEnrollment } from "./helpers.js";
import type { OperationIntent, OperationIntentsHost, RevokedIncarnation } from "./types.js";

/** Never resume or reuse an instance with unaddressable or retired work. */
export async function instanceNeedsReplacement(
  host: OperationIntentsHost,
  orgId: string,
  deviceId: string,
  createdAt: Date,
): Promise<boolean> {
  const unbound = await host.db
    .selectFrom("sandbox_operation_intents")
    .select("operation_id")
    .where("org_id", "=", orgId)
    .where("device_id", "=", deviceId)
    .where("state", "=", "revoked")
    .where("revoke_acknowledged", "=", false)
    .where("owner_acknowledged_uncertain", "=", false)
    .where("instance_created_at", "is", null)
    .executeTakeFirst();
  if (unbound) denied("Retire unresolved legacy work before using this device");
  return !!(await host.db
    .selectFrom("sandbox_operation_intents")
    .select("operation_id")
    .where("org_id", "=", orgId)
    .where("device_id", "=", deviceId)
    .where("state", "=", "revoked")
    .where("revoke_acknowledged", "=", false)
    .where((eb) => eb.or([eb("legacy", "=", true), eb("owner_acknowledged_uncertain", "=", true)]))
    .where("instance_created_at", "=", createdAt)
    .executeTakeFirst());
}

/** Only a fenced destruction of this exact cloud generation proves termination. */
export async function hasConfirmedDestruction(
  host: OperationIntentsHost,
  row: OperationIntent,
): Promise<boolean> {
  if (row.instance_machine_id || !row.instance_created_at || (await host.legacyEnrollment(row)))
    return false;
  return !!(await host.db
    .selectFrom("device_instance_destructions")
    .select("device_id")
    .where("device_id", "=", row.device_id)
    .where("provider", "=", row.provider)
    .where("instance_generation", "=", String(row.instance_created_at.getTime()))
    .where("confirmed", "=", true)
    .executeTakeFirst());
}

// Called after the conditional journal update, in the same receipt transaction.
// Destruction closes the obligation without proving the command ever exited.
export async function retireDestroyedIntent(
  host: OperationIntentsHost,
  row: OperationIntent,
): Promise<void> {
  if (!(await host.confirmedDestruction(row))) throw new Error("Destruction evidence changed");
  const marker = await host.db
    .selectFrom("device_provider_stop_evidence")
    .select(["obligation_id", "allocation_id"])
    .where("org_id", "=", row.org_id)
    .where("device_id", "=", row.device_id)
    .where("source_kind", "=", "operation")
    .where("source_id", "=", row.operation_id)
    .where("target_kind", "=", "tag")
    .where("target_id", "=", row.tag)
    .where("settled_at", "is", null)
    .where("retired_at", "is", null)
    .forUpdate()
    .executeTakeFirst();
  if (!marker) return;
  if (!marker.allocation_id || !row.instance_id) throw new Error("Missing original allocation");
  await host.db
    .selectFrom("device_provider_allocations")
    .select("allocation_id")
    .where("org_id", "=", row.org_id)
    .where("device_id", "=", row.device_id)
    .where("allocation_id", "=", marker.allocation_id)
    .where("resource_role", "=", "instance")
    .where("provider", "=", row.provider)
    .where("engine_resource_id", "=", row.instance_id)
    .where("state", "=", "retired")
    .forShare()
    .executeTakeFirstOrThrow();
  await exactIntentUpdate(host.db, row)
    .set({ outcome_unknown: true })
    .returning("operation_id")
    .executeTakeFirstOrThrow();
  await host.db
    .updateTable("device_provider_stop_evidence")
    .set({ retired_at: sql<Date>`clock_timestamp()` })
    .where("org_id", "=", row.org_id)
    .where("obligation_id", "=", marker.obligation_id)
    .where("settled_at", "is", null)
    .where("retired_at", "is", null)
    .returning("obligation_id")
    .executeTakeFirstOrThrow();
}

export async function hasLegacyEnrollment(
  host: OperationIntentsHost,
  row: OperationIntent,
): Promise<boolean> {
  return !!(await host.db
    .selectFrom("device_machines")
    .select("id")
    .where("org_id", "=", row.org_id)
    .where("device_id", "=", row.device_id)
    .executeTakeFirst());
}

/** Only a matching current enrollment can answer for a dial-in command. */
export async function resolveOriginalHandle(
  host: OperationIntentsHost,
  row: OperationIntent,
): Promise<SandboxHandle> {
  if (
    !row.instance_handle ||
    !row.instance_id ||
    row.instance_handle.id !== row.instance_id ||
    !row.instance_created_at
  )
    throw new Error("The original device instance is unavailable");
  if (row.legacy) throw new Error("A legacy operation ID cannot identify a v2 command");
  if (row.instance_machine_id !== (await readEnrollment(host, row.org_id, row.device_id, false)))
    throw new Error("The original enrollment is unavailable");
  return row.instance_handle;
}

/** A replacement may answer an in-flight call with a tombstone for a tag it never saw. */
export async function verifyIntentReply(
  host: OperationIntentsHost,
  row: OperationIntent,
): Promise<void> {
  if (row.instance_machine_id !== null) await host.originalHandle(row);
}

/** Confirmed destruction wakes exact revokes even after a device deletion stopped their retries. */
export async function recordInstanceDestruction(
  host: OperationIntentsHost,
  orgId: string,
  deviceId: string,
  instance: RevokedIncarnation,
): Promise<void> {
  await host.db
    .insertInto("device_instance_destructions")
    .values({
      device_id: deviceId,
      provider: instance.provider,
      instance_generation: instance.generation,
      confirmed: true,
    })
    .onConflict((oc) =>
      oc.columns(["device_id", "provider", "instance_generation"]).doUpdateSet({ confirmed: true }),
    )
    .execute();
  const rows = await host.db
    .selectFrom("sandbox_operation_intents")
    .select("operation_id")
    .where("org_id", "=", orgId)
    .where("device_id", "=", deviceId)
    .where("provider", "=", instance.provider)
    .where("instance_created_at", "=", new Date(Number(instance.generation)))
    .where("state", "=", "revoked")
    .where("revoke_acknowledged", "=", false)
    .where("owner_acknowledged_uncertain", "=", false)
    .execute();
  for (const { operation_id: operationId } of rows)
    await host.outbox.add({
      queue: "cap-kernel-maintenance",
      name: OPERATION_REVOKE,
      jobId: `${OPERATION_REVOKE}-${operationId}-destroyed`,
      data: { operationId, orgId },
      orgId,
    });
}
