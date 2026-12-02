import { sql } from "kysely";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { asPlatform } from "../infra/database/org-scope.js";
import type { OutboxService } from "../infra/outbox/outbox.service.js";
import { MAINTENANCE_QUEUE_NAME } from "../runtime/maintenance-queue.js";

/**
 * The stops of host services the kernel owes (local agents spec, call 5: a host service ends when
 * its extension is switched off in the org, disabled on the deployment or uninstalled). The owed
 * stop is state, `device_host_services.stop_owed_at`, set in the transaction that switches the
 * extension off and cleared only when the machine confirms the stop; the delivery is an outbox job
 * on the maintenance queue (`HostServiceAccess.deliverOwedStops`), owed by the same transaction and
 * again by every connect of a machine that still has owed stops (`DialInMachines.recordConnect`),
 * so a machine offline at the switch-off gets the stop when it comes back. A file of its own (no
 * Nest, no device graph), so the extension and dial-in modules can owe it without importing the
 * device access module.
 */
export const HOST_SERVICES_STOP_JOB = "device-host-services-stop";

/**
 * The data of {@link HOST_SERVICES_STOP_JOB}: which owed stops to deliver, narrowed by extension,
 * org and device (`orgId` gives the job its org scope, `runJob`); none of them: every owed stop.
 */
export interface HostServicesStopJobData {
  extension?: string;
  orgId?: string;
  deviceId?: string;
}

/** The deterministic job id (no `:`): one pending delivery per narrowing. */
export const hostServicesStopJobId = (data: HostServicesStopJobData): string =>
  `dhs-stop-${data.orgId ?? "all"}-${data.extension ?? "any"}-${data.deviceId ?? "any"}`;

/** Owes one delivery of the owed stops `data` narrows to, in the caller's transaction. */
export async function oweHostServicesDelivery(
  outbox: Pick<OutboxService, "add">,
  data: HostServicesStopJobData,
): Promise<void> {
  await outbox.add({
    queue: MAINTENANCE_QUEUE_NAME,
    name: HOST_SERVICES_STOP_JOB,
    jobId: hostServicesStopJobId(data),
    data,
    ...(data.orgId !== undefined && { orgId: data.orgId }),
  });
}

/**
 * Owes the stop of `extension`'s host services, in the caller's transaction (`db`): marks every
 * placement of it in `orgId` (every org when absent) as owed, and owes their delivery.
 */
export async function oweHostServicesStop(
  db: KernelSchemaDb,
  outbox: Pick<OutboxService, "add">,
  data: { extension: string; orgId?: string },
): Promise<void> {
  const { extension, orgId } = data;
  // always bumped: an earlier mark an ensure is clearing after its own stop never hides this one
  const owed = { stop_owed_at: sql<Date>`now()` as unknown as Date };
  if (orgId !== undefined)
    await db
      .updateTable("device_host_services")
      .set(owed)
      .where("org_id", "=", orgId)
      .where("extension", "=", extension)
      .execute();
  else
    await asPlatform("owe host service stops for a deployment extension change", async () => {
      // org-filter: deployment-wide: an extension disabled on the deployment stops its host
      // services in every organization
      await db
        .updateTable("device_host_services")
        .set(owed)
        .where("extension", "=", extension)
        .execute();
    });
  await oweHostServicesDelivery(outbox, data);
}
