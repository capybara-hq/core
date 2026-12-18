import type { KernelSchemaDb } from "../db/kernel-schema.js";
import type { OutboxService } from "../infra/outbox/outbox.service.js";

/**
 * The job that ends the background tasks still running on a revoked machine (a local logout, an
 * admin's sign-out, the device's deletion, a re-enrollment that replaces the machine, an account
 * sign-out or password change revoking its credentials): nothing will report
 * their end any more, so each finishes `lost` with an unknown outcome (`stop_unconfirmed`).
 */
export const BACKGROUND_MACHINE_REVOKED_JOB = "background-machine-revoked";

export interface BackgroundMachineRevokedData {
  orgId: string;
  deviceId: string;
  machineId: string;
}

/** Its job id: one per revoked machine (no `:`). */
export const backgroundMachineRevokedJobId = (machineId: string): string =>
  `${BACKGROUND_MACHINE_REVOKED_JOB}-${machineId}`;

/**
 * Owes, in the revocation's transaction, the end of the tasks running on `machineId` (those whose
 * start operation was bound to it): an outbox row, written only when there is such a task. Tasks
 * of another machine of the device are not touched.
 */
export async function oweBackgroundTasksOfRevokedMachine(
  db: KernelSchemaDb,
  outbox: Pick<OutboxService, "add">,
  data: BackgroundMachineRevokedData,
): Promise<void> {
  const running = await db
    .selectFrom("background_tasks as t")
    .innerJoin("sandbox_operation_intents as i", (j) =>
      j.onRef("i.org_id", "=", "t.org_id").onRef("i.operation_id", "=", "t.operation_id"),
    )
    .select("t.id")
    .where("t.org_id", "=", data.orgId)
    .where("t.device_id", "=", data.deviceId)
    .where("t.status", "=", "running")
    .where("i.instance_machine_id", "=", data.machineId)
    .limit(1)
    .executeTakeFirst();
  if (!running) return;
  await outbox.add({
    queue: "cap-kernel-maintenance",
    name: BACKGROUND_MACHINE_REVOKED_JOB,
    jobId: backgroundMachineRevokedJobId(data.machineId),
    data,
    orgId: data.orgId,
  });
}
