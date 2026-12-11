import { sql } from "kysely";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { asPlatform, withOrgScope } from "../infra/database/org-scope.js";
import type { OutboxService } from "../infra/outbox/outbox.service.js";
import { MAINTENANCE_QUEUE_NAME } from "../runtime/maintenance-queue.js";

/**
 * The stops of host services the kernel owes (local agents spec, calls 1 and 5; device model
 * simplification design §6.2): a host service ends when its extension is switched off in the org,
 * disabled on the deployment or uninstalled; when the extension's revision grant stops covering
 * it (revoked whole, its `permissions.deviceaccess.host:<service>` key revoked or retired, or the
 * grant leaving `approved | partially_revoked` by any other transition,
 * `ExtensionRevisionGrants`); when the machine's owner withdraws consent on the machine (a service
 * gone from the reported consent, or host services turned off or to never, `MachineConsents`); and
 * when its person or device goes: the device is deleted, the person is removed from the org, or
 * their account is disabled. The owed stop is state, `device_host_services.stop_owed_at`, set in
 * the transaction that makes the change and cleared only when the machine confirms the stop (or,
 * for a deleted device, when the delivery finds the device gone: its machine is closed with 4003
 * or refused with 401, and `capybara-device` stops every host service it runs at that terminal end
 * before it exits; a disabled account's devices stay owed until a machine confirms). The delivery
 * is an outbox job on the maintenance queue (`HostServiceAccess.deliverOwedStops`), owed by the
 * same transaction, again by every connect of a machine that still has owed stops
 * (`DialInMachines.recordConnect`), so a machine offline at the change gets the stop when it comes
 * back, and again by the periodic sweep (`HostServiceStopSweepJob`) for a machine that stayed
 * connected while a delivery job ran out of retries. A file of its own (no Nest, no device graph),
 * so the extension, identity, org and dial-in modules can owe it without importing the device
 * access module.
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

/**
 * The mark of an owed stop as a job id part: `stop_owed_at` in microseconds since the epoch (the
 * owing transaction's `now()`), selected with {@link owedMarkMicros}.
 */
export const owedMarkMicros = sql<string>`(extract(epoch from stop_owed_at) * 1000000)::bigint::text`;

/**
 * The deterministic job id (no `:`): one delivery per narrowing and per mark, `mark` being the
 * latest `stop_owed_at` it delivers ({@link owedMarkMicros}). A mark made while an earlier
 * delivery of the same narrowing runs (or is still kept by the queue) gets a job of its own, so
 * the queue never folds it into a delivery that already read its rows; owing the same mark again
 * (a machine's reconnects) stays one job.
 */
export const hostServicesStopJobId = (data: HostServicesStopJobData, mark: string): string =>
  `dhs-stop-${data.orgId ?? "all"}-${data.extension ?? "any"}-${data.deviceId ?? "any"}-${mark}`;

/**
 * Owes one delivery of the owed stops `data` narrows to, in the caller's transaction, under the
 * latest mark among them (`mark`, {@link owedMarkMicros}).
 */
export async function oweHostServicesDelivery(
  outbox: Pick<OutboxService, "add">,
  data: HostServicesStopJobData,
  mark: string,
): Promise<void> {
  await outbox.add({
    queue: MAINTENANCE_QUEUE_NAME,
    name: HOST_SERVICES_STOP_JOB,
    jobId: hostServicesStopJobId(data, mark),
    data,
    ...(data.orgId !== undefined && { orgId: data.orgId }),
  });
}

/** The latest of the marks `rows` returned, or null when no placement was marked. */
export function latestMark(rows: readonly { mark: string }[]): string | null {
  let latest: bigint | null = null;
  for (const r of rows) {
    const m = BigInt(r.mark);
    if (latest === null || m > latest) latest = m;
  }
  return latest === null ? null : latest.toString();
}

/**
 * Owes the stop of host services, in the caller's transaction (`db`): marks every placement of
 * `extension` (of every extension when absent) in `orgId` (every org when absent) as owed, and
 * owes their delivery. Nothing is owed where no placement was marked.
 */
export async function oweHostServicesStop(
  db: KernelSchemaDb,
  outbox: Pick<OutboxService, "add">,
  data: { extension?: string; orgId?: string },
  /** What changed (the platform scope's reason for a deployment-wide write). */
  reason: string,
): Promise<void> {
  const { extension, orgId } = data;
  // always bumped: an earlier mark an ensure is clearing after its own stop never hides this one
  const owed = { stop_owed_at: sql<Date>`now()` as unknown as Date };
  const rows =
    orgId !== undefined
      ? // the org's own rows, in its scope (a writer reached without one, as from a test seam)
        await withOrgScope(orgId, () =>
          db
            .updateTable("device_host_services")
            .set(owed)
            .where("org_id", "=", orgId)
            .$if(extension !== undefined, (q) => q.where("extension", "=", extension as string))
            .returning(owedMarkMicros.as("mark"))
            .execute(),
        )
      : await asPlatform(`owe host service stops: ${reason}`, async () => {
          // org-filter: deployment-wide: an extension disabled on the deployment, or its revision
          // grant no longer covering a host service, stops host services in every organization
          return await db
            .updateTable("device_host_services")
            .set(owed)
            .$if(extension !== undefined, (q) => q.where("extension", "=", extension as string))
            .returning(owedMarkMicros.as("mark"))
            .execute();
        });
  const mark = latestMark(rows);
  if (mark !== null) await oweHostServicesDelivery(outbox, data, mark);
}

/**
 * Owes the stop of the host services of `plugin` whose revision grant stopped covering them, in
 * the caller's transaction (`db`): `orgId` null for a deployment-wide grant change (every org),
 * `services` the service names it no longer covers (every one of the plugin's when absent).
 * `reason` names the change (the platform scope's reason for a deployment-wide write).
 */
export async function oweHostServicesStopOfExtension(
  db: KernelSchemaDb,
  outbox: Pick<OutboxService, "add">,
  orgId: string | null,
  plugin: string,
  reason: string,
  services?: readonly string[],
): Promise<void> {
  if (services === undefined) {
    await oweHostServicesStop(
      db,
      outbox,
      { extension: plugin, ...(orgId !== null && { orgId }) },
      reason,
    );
    return;
  }
  if (services.length === 0) return;
  const owed = { stop_owed_at: sql<Date>`now()` as unknown as Date };
  const rows =
    orgId !== null
      ? await withOrgScope(orgId, () =>
          db
            .updateTable("device_host_services")
            .set(owed)
            .where("org_id", "=", orgId)
            .where("extension", "=", plugin)
            .where("service", "in", [...services])
            .returning(owedMarkMicros.as("mark"))
            .execute(),
        )
      : await asPlatform(`owe host service stops: ${reason}`, async () => {
          // org-filter: deployment-wide: a revision grant is the deployment's, so the host
          // services it no longer covers stop in every organization
          return await db
            .updateTable("device_host_services")
            .set(owed)
            .where("extension", "=", plugin)
            .where("service", "in", [...services])
            .returning(owedMarkMicros.as("mark"))
            .execute();
        });
  const latest = latestMark(rows);
  if (latest !== null)
    await oweHostServicesDelivery(
      outbox,
      { extension: plugin, ...(orgId !== null && { orgId }) },
      latest,
    );
}

/**
 * Owes the stop of host services on one device of `orgId`, in the caller's transaction (`db`):
 * every placement when `keepServiceIds` is absent; otherwise every started placement (one with a
 * digest: an intent row belongs to the start writing it) whose service id (`<extension>.<service>`)
 * is not in `keepServiceIds` (the machine's owner withdrew consent on the machine,
 * `MachineConsents`). One delivery for the device.
 */
export async function oweHostServicesStopOnDevice(
  db: KernelSchemaDb,
  outbox: Pick<OutboxService, "add">,
  data: { orgId: string; deviceId: string; keepServiceIds?: readonly string[] },
): Promise<void> {
  const keep = data.keepServiceIds;
  const rows = await withOrgScope(data.orgId, () =>
    db
      .updateTable("device_host_services")
      .set({ stop_owed_at: sql<Date>`now()` as unknown as Date })
      .where("org_id", "=", data.orgId)
      .where("device_id", "=", data.deviceId)
      .$if(keep !== undefined, (q) =>
        q
          .where("digest", "is not", null)
          .$if((keep as readonly string[]).length > 0, (k) =>
            k.where(sql<string>`extension || '.' || service`, "not in", [
              ...(keep as readonly string[]),
            ]),
          ),
      )
      .returning(owedMarkMicros.as("mark"))
      .execute(),
  );
  const mark = latestMark(rows);
  if (mark !== null)
    await oweHostServicesDelivery(outbox, { orgId: data.orgId, deviceId: data.deviceId }, mark);
}

/**
 * Owes the stop of every host service on `deviceIds` of `orgId`, in the caller's transaction
 * (`db`): the devices are deleted, or their person leaves the org. Marks their placements owed and
 * owes one delivery per device that had one.
 */
export async function oweHostServicesStopOnDevices(
  db: KernelSchemaDb,
  outbox: Pick<OutboxService, "add">,
  data: { orgId: string; deviceIds: readonly string[] },
): Promise<void> {
  if (data.deviceIds.length === 0) return;
  const rows = await withOrgScope(data.orgId, () =>
    db
      .updateTable("device_host_services")
      .set({ stop_owed_at: sql<Date>`now()` as unknown as Date })
      .where("org_id", "=", data.orgId)
      .where("device_id", "in", [...data.deviceIds])
      .returning(["device_id", owedMarkMicros.as("mark")])
      .execute(),
  );
  await owePerDevice(
    outbox,
    rows.map((r) => ({ org_id: data.orgId, ...r })),
  );
}

/**
 * Owes the stop of every host service on the personal devices of `accountId`, in every org, in the
 * caller's transaction (`db`): the account is disabled. One delivery per device that had one.
 */
export async function oweHostServicesStopOfAccount(
  db: KernelSchemaDb,
  outbox: Pick<OutboxService, "add">,
  accountId: string,
): Promise<void> {
  const rows = await asPlatform("owe host service stops of a disabled account", async () => {
    // org-filter: deployment-wide: a disabled account's host services stop in every organization
    return await db
      .updateTable("device_host_services")
      .set({ stop_owed_at: sql<Date>`now()` as unknown as Date })
      .where("device_id", "in", (eb) =>
        eb
          .selectFrom("devices")
          .select("id")
          .where("owner_kind", "=", "personal")
          .where("owner_account_id", "=", accountId),
      )
      .returning(["org_id", "device_id", owedMarkMicros.as("mark")])
      .execute();
  });
  await owePerDevice(outbox, rows);
}

/** One delivery per (org, device) among `rows`, under the latest mark of each. */
async function owePerDevice(
  outbox: Pick<OutboxService, "add">,
  rows: readonly { org_id: string; device_id: string; mark: string }[],
): Promise<void> {
  const byDevice = new Map<string, { orgId: string; marks: { mark: string }[] }>();
  for (const r of rows) {
    const d = byDevice.get(r.device_id) ?? { orgId: r.org_id, marks: [] };
    d.marks.push({ mark: r.mark });
    byDevice.set(r.device_id, d);
  }
  for (const [deviceId, d] of byDevice) {
    const mark = latestMark(d.marks);
    if (mark !== null) await oweHostServicesDelivery(outbox, { orgId: d.orgId, deviceId }, mark);
  }
}
