import type { OutboxService } from "../infra/outbox/outbox.service.js";
import { MAINTENANCE_QUEUE_NAME } from "../runtime/maintenance-queue.js";

/**
 * The stop of an extension's host services (local agents spec, call 5: a host service ends when its
 * extension is switched off in the org, disabled on the deployment or uninstalled): an outbox job
 * on the maintenance queue, owed in the transaction that switches the extension off, handled by
 * `HostServiceAccess.stopForExtension`. A file of its own (no Nest, no device graph), so the
 * extension modules can owe it without importing the device access module.
 */
export const HOST_SERVICES_STOP_JOB = "device-host-services-stop";

/**
 * The data of {@link HOST_SERVICES_STOP_JOB}: the extension, and the org it was switched off in
 * (`orgId` gives the job its org scope, `runJob`); without `orgId` every org (a deployment-wide
 * disable).
 */
export interface HostServicesStopJobData {
  extension: string;
  orgId?: string;
}

/** The deterministic job id (no `:`): one pending stop per (org or deployment, extension). */
export const hostServicesStopJobId = (data: HostServicesStopJobData): string =>
  `dhs-stop-${data.orgId ?? "all"}-${data.extension}`;

/**
 * Owes the stop of `extension`'s host services, in the caller's transaction: in `orgId`, or in every
 * org when absent. A stop already pending for the same scope covers this one (it reads the
 * devices when it runs).
 */
export async function oweHostServicesStop(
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
