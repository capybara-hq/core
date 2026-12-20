import { sql } from "kysely";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { stopBinding } from "../devices/grant-lifecycle.js";
import { fenceWithdrawal } from "../devices/withdrawal-fence.js";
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
 * their account is disabled; and when the provider of its device is switched off by any of the
 * extension paths above ({@link oweHostServicesStopOfProvider}, which also owes the close of the
 * provider's machines with `DEVICE_CLOSE_PROVIDER_OFF`), or found off by the gateway
 * (`DialInMachines.oweProviderOffStops`, a backstop for a path that owed nothing, such as a
 * catalog scope change before its scope sync ran). The owed stop is state, `device_host_services.stop_owed_at`, set in
 * the transaction that makes the change. Dependent trees owe their own exact stops before
 * the service can retire. Deletion alone cannot establish a stop. The delivery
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

export const markedHost = [
  "org_id",
  "device_id",
  "extension",
  "service",
  "placement_id",
  owedMarkMicros.as("mark"),
] as const;

type MarkedHost = {
  org_id: string;
  device_id: string;
  extension: string;
  service: string;
  placement_id: string | null;
};

/**
 * The host UPDATE conflicts with admission's FOR SHARE. Read bindings in a separate
 * statement so a launch that committed while the UPDATE waited is visible. Never
 * take device or placement locks here, since admission takes them before the host.
 */
export async function stopHostTrees(
  db: KernelSchemaDb,
  outbox: Pick<OutboxService, "add">,
  rows: readonly MarkedHost[],
) {
  const ordered = [...rows].sort((a, b) => {
    for (const key of ["org_id", "device_id", "placement_id"] as const) {
      const left = a[key] ?? "",
        right = b[key] ?? "";
      if (left !== right) return left < right ? -1 : 1;
    }
    return 0;
  });
  for (const row of ordered) {
    const { org_id: orgId, device_id: deviceId, placement_id: placementId } = row;
    // Unattributed legacy debt must wait for its own settlement proof.
    if (!placementId) continue;
    await withOrgScope(orgId, async () => {
      const bindings = await db
        .selectFrom("device_work_bindings")
        .selectAll()
        .where("org_id", "=", orgId)
        .where("device_id", "=", deviceId)
        .where("placement_id", "=", placementId)
        .where("service", "=", `${row.extension}.${row.service}`)
        .where("tree_id", "is not", null)
        .where("status", "not in", ["stopping", "stopped"])
        .orderBy("id")
        .forUpdate()
        .execute();
      for (const binding of bindings) await stopBinding(db, outbox, binding, "service_withdrawn");
    });
  }
}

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
  // an extension switched off may be a device provider: the host services on its devices stop
  // too, and its machines are closed (one choke point for every switch-off path)
  if (extension !== undefined)
    await oweHostServicesStopOfProvider(db, outbox, orgId ?? null, extension, reason);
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
            .returning(markedHost)
            .execute(),
        )
      : await asPlatform(`owe host service stops: ${reason}`, async () => {
          // org-filter: deployment-wide: an extension disabled on the deployment, or its revision
          // grant no longer covering a host service, stops host services in every organization
          return await db
            .updateTable("device_host_services")
            .set(owed)
            .$if(extension !== undefined, (q) => q.where("extension", "=", extension as string))
            .returning(markedHost)
            .execute();
        });
  await stopHostTrees(db, outbox, rows);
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
  unowedOnly = false,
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
            .$if(unowedOnly, (q) => q.where("stop_owed_at", "is", null))
            .returning(markedHost)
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
            .$if(unowedOnly, (q) => q.where("stop_owed_at", "is", null))
            .returning(markedHost)
            .execute();
        });
  await stopHostTrees(db, outbox, rows);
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
  data: {
    orgId: string;
    deviceId: string;
    keepServiceIds?: readonly string[];
    /** Marks only placements not owed yet (a re-check that may repeat, `DialInMachines`). */
    unowedOnly?: boolean;
  },
): Promise<void> {
  const keep = data.keepServiceIds;
  const rows = await withOrgScope(data.orgId, () =>
    db
      .updateTable("device_host_services")
      .set({ stop_owed_at: sql<Date>`now()` as unknown as Date })
      .where("org_id", "=", data.orgId)
      .where("device_id", "=", data.deviceId)
      .$if(data.unowedOnly === true, (q) => q.where("stop_owed_at", "is", null))
      .$if(keep !== undefined, (q) =>
        q
          .where("digest", "is not", null)
          .$if((keep as readonly string[]).length > 0, (k) =>
            k.where(sql<string>`extension || '.' || service`, "not in", [
              ...(keep as readonly string[]),
            ]),
          ),
      )
      .returning(markedHost)
      .execute(),
  );
  await stopHostTrees(db, outbox, rows);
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
      .returning(markedHost)
      .execute(),
  );
  await stopHostTrees(db, outbox, rows);
  await owePerDevice(outbox, rows);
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
      .returning(markedHost)
      .execute();
  });
  await stopHostTrees(db, outbox, rows);
  await owePerDevice(outbox, rows);
}

/**
 * The maintenance job that tells every gateway replica a device provider was switched off
 * ({@link DeviceProviderOffJobData}): its body publishes {@link DEVICE_PROVIDER_OFF_TOPIC}, and
 * each replica closes the machines it holds of that provider's devices with
 * `DEVICE_CLOSE_PROVIDER_OFF` (4004) when the provider is off for them. Owed by the switch-off's
 * transaction (an outbox row, so a crash after the commit still closes them); a lost bus message
 * is covered by the gateway's own checks (an event, the periodic credential check, a connect).
 */
export const DEVICE_PROVIDER_OFF_JOB = "device-provider-off";

/** The bus topic of {@link DEVICE_PROVIDER_OFF_JOB}'s notice: `{ provider, orgId }`. */
export const DEVICE_PROVIDER_OFF_TOPIC = "device.provider-off";

/** The data of {@link DEVICE_PROVIDER_OFF_JOB}: the provider, and its org (none: every org). */
export interface DeviceProviderOffJobData {
  provider: string;
  orgId?: string;
}

/** The notice on {@link DEVICE_PROVIDER_OFF_TOPIC}: `orgId` null for every org. */
export interface DeviceProviderOffNotice {
  provider: string;
  orgId: string | null;
}

/**
 * Owes, in the caller's transaction (`db`), what a device provider switched off owes its devices
 * (device model simplification design §5.2, §6.2): the stop of every host service on the devices
 * `provider` serves, in `orgId` (every org when null: switched off on the deployment, or its
 * revision grant no longer covering it), one delivery per device; and, when it serves any live
 * device there, the close of their machines ({@link DEVICE_PROVIDER_OFF_JOB}). Nothing is owed
 * for an extension that serves no device. `reason` names the change.
 */
export async function oweHostServicesStopOfProvider(
  db: KernelSchemaDb,
  outbox: Pick<OutboxService, "add">,
  orgId: string | null,
  provider: string,
  reason: string,
  scope?: "org-provider" | "platform-provider",
): Promise<void> {
  // Match the page worker's fence-first order, including repeated disables.
  await fenceWithdrawal(db, outbox, orgId, provider, scope);
  const owed = { stop_owed_at: sql<Date>`now()` as unknown as Date };
  const work = async () => {
    const rows = await db
      .updateTable("device_host_services")
      .set(owed)
      .$if(orgId !== null, (q) => q.where("org_id", "=", orgId as string))
      .where("device_id", "in", (eb) =>
        eb
          .selectFrom("devices")
          .select("id")
          .where("provider", "=", provider)
          .$if(orgId !== null, (q) => q.where("org_id", "=", orgId as string)),
      )
      .returning(markedHost)
      .execute();
    const served = await db
      .selectFrom("devices")
      .select(["id", sql<string>`(extract(epoch from now()) * 1000000)::bigint::text`.as("mark")])
      .where("provider", "=", provider)
      .where("deleted_at", "is", null)
      .$if(orgId !== null, (q) => q.where("org_id", "=", orgId as string))
      .limit(1)
      .executeTakeFirst();
    return { rows, served };
  };
  // org-filter: deployment-wide when orgId is null: a device provider disabled on the deployment,
  // or its revision grant no longer covering it, serves no device in any organization
  const { rows, served } =
    orgId !== null
      ? await withOrgScope(orgId, work)
      : await asPlatform(`owe the stops of a device provider switched off: ${reason}`, work);
  await stopHostTrees(db, outbox, rows);
  await owePerDevice(outbox, rows);
  if (served === undefined) return;
  const data: DeviceProviderOffJobData = { provider, ...(orgId !== null && { orgId }) };
  await outbox.add({
    queue: MAINTENANCE_QUEUE_NAME,
    name: DEVICE_PROVIDER_OFF_JOB,
    // one per switch-off (the transaction's time); no `:`
    jobId: `dpo-${orgId ?? "all"}-${provider}-${served.mark}`,
    data,
    ...(orgId !== null && { orgId }),
  });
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
