import {
  DeviceAccessError,
  type DeviceServiceStatus,
  deviceServiceId,
} from "@capybara-hq/plugin-sdk";
import { sql } from "kysely";
import { readEnrollment, serverAllows } from "../../devices/owner-consent.js";
import { isExtensionEnabled } from "../../extensions/enabled.js";
import {
  grantCoversHostServiceLocked,
  instanceRevision,
} from "../../extensions/revision-grants.js";
import { audit } from "../../identity/audit.js";
import type { DeviceAccessCaller } from "../device-access.service.js";
import { LOCAL_SERVICE } from "../host-decisions.js";
import { lockHostDevice } from "../host-gate.js";
import { restarting } from "../host-intents.js";
import type { PlacementKey } from "../host-placements.js";
import {
  latestMark,
  markedHost,
  oweHostServicesDelivery,
  stopHostTrees,
} from "../host-service-stop.js";
import { forgetHostStart, recordHostStart } from "../host-starts.js";
import {
  HOST_SERVICE_STARTED_ACTION,
  hostKeyDropped,
  hostKeyRevoked,
  notEnabled,
} from "./errors.js";
import type { Admitted, HostServiceHost, InstallAttempt } from "./types.js";

export function readPlacement(
  host: HostServiceHost,
  k: Omit<PlacementKey, "placementId">,
  lock = false,
) {
  return host.db
    .selectFrom("device_service_placements")
    .selectAll()
    .where("org_id", "=", k.orgId)
    .where("device_id", "=", k.deviceId)
    .where("extension", "=", k.extension)
    .where("service", "=", k.service)
    .$if(lock, (q) => q.forUpdate())
    .executeTakeFirst();
}

/** The owed stop mark of the placement, or null. */
export async function readOwedMark(
  host: HostServiceHost,
  a: Admitted,
  extension: string,
  service: string,
): Promise<Date | null> {
  const row = await host.db
    .selectFrom("device_host_services")
    .select("stop_owed_at")
    .where("org_id", "=", a.orgId)
    .where("device_id", "=", a.deviceId)
    .where("extension", "=", extension)
    .where("service", "=", service)
    .executeTakeFirst();
  return row?.stop_owed_at ?? null;
}

export async function requireIntent(
  host: HostServiceHost,
  a: Pick<Admitted, "orgId" | "deviceId">,
  extension: string,
  service: string,
  placementId: string,
): Promise<void> {
  const intent = await host.db
    .selectFrom("device_host_services")
    .select("placement_id")
    .where("org_id", "=", a.orgId)
    .where("device_id", "=", a.deviceId)
    .where("extension", "=", extension)
    .where("service", "=", service)
    .where("stop_owed_at", "is", null)
    .forShare()
    .executeTakeFirst();
  if (intent?.placement_id !== placementId) throw restarting();
}

function superseded() {
  return new DeviceAccessError(
    "provider_unavailable",
    "This installation was superseded by a newer attempt. Check the current service status.",
  );
}

// The placement lock can expire while a replica waits on the device. Compare inside
// the device transaction, before dispatch and again before writing either outcome.
export async function requireCurrentAttempt(
  host: HostServiceHost,
  a: Admitted,
  placementId: string,
) {
  const current = a.attempt;
  if (!current?.ordinaryLocal) return;
  const found = await host.db
    .selectFrom("device_service_placements")
    .select("placement_id")
    .where("org_id", "=", a.orgId)
    .where("device_id", "=", a.deviceId)
    .where("placement_id", "=", placementId)
    .where("generation", "=", current.generation)
    .where("install_dispatched_at", "=", sql<Date>`${current.dispatchedAt}::timestamptz`)
    .forUpdate()
    .executeTakeFirst();
  if (!found) throw superseded();
}

/** Commit the possible-send fence before any non-probe provider call. */
export async function beginInstallTx(
  host: HostServiceHost,
  k: PlacementKey & { requireUnsent: boolean },
): Promise<InstallAttempt> {
  await lockHostDevice(host.db, host.authority, k);
  const p = await readPlacement(host, k, true);
  if (!p || p.placement_id !== k.placementId) throw restarting();
  const ordinaryLocal =
    deviceServiceId(k.extension, k.service) === LOCAL_SERVICE && p.rotation_from === null;
  if (k.requireUnsent) {
    if (p.install_dispatched_at !== null) throw superseded();
    // A concurrent first refusal can clear the marker and remove our intent.
    await requireIntent(host, k, k.extension, k.service, k.placementId);
  }
  const previouslyDenied =
    ordinaryLocal &&
    p.install_dispatched_at === null &&
    !!(await host.db
      .selectFrom("device_host_service_starts")
      .select("state")
      .where("org_id", "=", k.orgId)
      .where("device_id", "=", k.deviceId)
      .where("placement_id", "=", k.placementId)
      .where("state", "=", "denied")
      .executeTakeFirst());
  if (k.requireUnsent && previouslyDenied) throw superseded();
  // Publish waiting together with the possible-send marker. A failed acquisition of
  // the device before this point must leave an ordinary installation retryable.
  await recordHostStart(host.db, k, k.placementId, "waiting");
  // Advance even on retries so an overlapping send invalidates a first-attempt rollback.
  const row = await host.db
    .updateTable("device_service_placements")
    .set({
      install_dispatched_at: sql<Date>`greatest(clock_timestamp(),install_dispatched_at+interval '1 microsecond')`,
    })
    .where("org_id", "=", k.orgId)
    .where("device_id", "=", k.deviceId)
    .where("placement_id", "=", k.placementId)
    .where("extension", "=", k.extension)
    .where("service", "=", k.service)
    .where("status", "in", ["installing", "ready"])
    .returning(sql<string>`install_dispatched_at::text`.as("attempt"))
    .executeTakeFirst();
  if (!row) throw restarting();
  return {
    first: p.install_dispatched_at === null && p.status === "installing",
    ordinaryLocal,
    previouslyDenied,
    dispatchedAt: row.attempt,
    generation: p.generation,
  };
}

/** A final gate refusal proves only this attempt was never handed to the provider. */
export async function skipFirstInstallTx(
  host: HostServiceHost,
  k: PlacementKey,
  first: InstallAttempt,
): Promise<void> {
  await lockHostDevice(host.db, host.authority, k);
  const cleared = await host.db
    .updateTable("device_service_placements")
    .set({ install_dispatched_at: null })
    .where("org_id", "=", k.orgId)
    .where("device_id", "=", k.deviceId)
    .where("extension", "=", k.extension)
    .where("service", "=", k.service)
    .where("placement_id", "=", k.placementId)
    .where("generation", "=", first.generation)
    .where("status", "in", ["installing", "sealed", "retiring"])
    .where("install_dispatched_at", "=", sql<Date>`${first.dispatchedAt}::timestamptz`)
    .returning("status")
    .executeTakeFirst();
  if (!cleared && first.ordinaryLocal) throw superseded();
  if (cleared?.status === "installing" && first.previouslyDenied)
    return recordHostStart(host.db, k, k.placementId, "denied");
  if (cleared?.status === "installing")
    await host.db
      .deleteFrom("device_host_service_starts")
      .where("org_id", "=", k.orgId)
      .where("device_id", "=", k.deviceId)
      .where("extension", "=", k.extension)
      .where("service", "=", k.service)
      .where("placement_id", "=", k.placementId)
      .where("state", "=", "waiting")
      .execute();
}

export async function changeStatusTx(
  host: HostServiceHost,
  k: PlacementKey,
  status: "retired" | "retiring",
): Promise<boolean> {
  await lockHostDevice(host.db, host.authority, k);
  const exact = await host.db
    .selectFrom("device_service_placements")
    .selectAll()
    .where("org_id", "=", k.orgId)
    .where("device_id", "=", k.deviceId)
    .where("placement_id", "=", k.placementId)
    .where("extension", "=", k.extension)
    .where("service", "=", k.service)
    .forUpdate()
    .executeTakeFirst();
  if (!exact) return false;
  const pending = await host.db
    .selectFrom("device_work_bindings")
    .select("id")
    .where("org_id", "=", k.orgId)
    .where("device_id", "=", k.deviceId)
    .where("placement_id", "=", k.placementId)
    .where("status", "!=", "stopped")
    .executeTakeFirst();
  if (pending) return false;
  const row = await host.db
    .updateTable("device_service_placements")
    .set({ status, updated_at: sql<Date>`clock_timestamp()` })
    .where("org_id", "=", k.orgId)
    .where("placement_id", "=", k.placementId)
    .where("status", "in", status === "retired" ? ["retiring"] : ["sealed", "retiring"])
    .returning("generation")
    .executeTakeFirst();
  return !!row;
}

/**
 * Records the placement of the service on the admitted device: `null` writes the intent (the row
 * as it is, or a new one with no start yet), a start its digest and time. It never touches an
 * owed stop: only a confirmed stop clears that.
 * Its own transaction, under the placement lock taken outside it.
 */
export async function placeTx(
  host: HostServiceHost,
  a: Admitted,
  extension: string,
  service: string,
  placementId: string,
  started: { digest: string; startedAt: string | null } | null,
): Promise<void> {
  await lockHostDevice(host.db, host.authority, a);
  if (started) await requireCurrentAttempt(host, a, placementId);
  const p = await readPlacement(
    host,
    { orgId: a.orgId, deviceId: a.deviceId, extension, service },
    true,
  );
  const enrollment = await readEnrollment(host.db, a);
  if (
    !p ||
    p.placement_id !== placementId ||
    p.account_id !== a.accountId ||
    (p.status !== "installing" && p.status !== "ready") ||
    p.digest !== a.digest ||
    !enrollment ||
    enrollment.machineId !== p.machine_id ||
    enrollment.ceiling.epoch !== p.epoch ||
    !(await serverAllows(host.db, a, "service", deviceServiceId(extension, service), p.digest))
  )
    throw restarting();
  if (!started) {
    // Clearing the marker after a proven refusal permits replacement, not a passive retry.
    if (
      a.install?.requireUnsent &&
      (await host.db
        .selectFrom("device_host_service_starts")
        .select("placement_id")
        .where("org_id", "=", a.orgId)
        .where("device_id", "=", a.deviceId)
        .where("placement_id", "=", placementId)
        .where("state", "=", "denied")
        .executeTakeFirst())
    )
      throw superseded();
    await host.db
      .insertInto("device_host_services")
      .values({
        org_id: a.orgId,
        device_id: a.deviceId,
        extension,
        service,
        placement_id: placementId,
        digest: null,
        started_at: null,
      })
      .onConflict((oc) => oc.columns(["device_id", "extension", "service"]).doNothing())
      .execute();
    await requireIntent(host, a, extension, service, placementId);
    return;
  }
  // Completion may only update an existing live intent. Detachment retains
  // the old placement ID as a generation fence, never as authority to insert.
  const startedAt =
    started.startedAt != null && !Number.isNaN(Date.parse(started.startedAt))
      ? new Date(started.startedAt)
      : null;
  const updated = await host.db
    .updateTable("device_host_services")
    .set({ digest: started.digest, started_at: startedAt })
    .where("org_id", "=", a.orgId)
    .where("device_id", "=", a.deviceId)
    .where("extension", "=", extension)
    .where("service", "=", service)
    .where("placement_id", "=", placementId)
    .where("stop_owed_at", "is", null)
    .returning("placement_id")
    .executeTakeFirst();
  if (!updated) throw restarting();
  await recordHostStart(
    host.db,
    { orgId: a.orgId, deviceId: a.deviceId, extension, service },
    placementId,
    "running",
  );
  if (p.status === "installing")
    await host.db
      .updateTable("device_service_placements")
      .set({ status: "ready", rotation_from: null, updated_at: sql<Date>`clock_timestamp()` })
      .where("org_id", "=", a.orgId)
      .where("placement_id", "=", placementId)
      .where("status", "=", "installing")
      .executeTakeFirstOrThrow();
}

/**
 * Why a host service of `caller` may not start or keep running now, or null. In a short
 * transaction of its own:
 * - the extension is on in the org and on the deployment, read with `FOR SHARE` on the org row
 *   and the `extension_installs` row: an org switch-off locks the org and a deployment
 *   switch-off or a promotion updates the install before it marks placements owed, so one still
 *   open waits this read out and is then seen (never a stale answer while its placement UPDATE
 *   missed a row inserted meanwhile);
 * - the calling revision's live grant covers the host key and both required realms,
 *   read with its grant row `FOR SHARE` (a revocation still open is waited out and seen);
 * - when the install's approved revision is another one (a draining instance of an older
 *   revision, a promotion committed meanwhile), its grant covers the service too: a promotion to a
 *   revision that drops the service owes the stops of the rows it saw, and a start after it
 *   is refused here.
 * An instance with no revision record is governed by no grant (only the switches apply).
 * Called with the placement lock held, never the other way round.
 */
export async function startRefusalTx(
  host: HostServiceHost,
  caller: DeviceAccessCaller,
  orgId: string,
  service: string,
): Promise<DeviceAccessError | null> {
  await host.db
    .selectFrom("orgs")
    .select("id")
    .where("id", "=", orgId)
    .forShare()
    .executeTakeFirst();
  // deployment-wide: the extension's install record (none for a config-declared extension)
  const install = await host.db
    .selectFrom("extension_installs")
    .select(["desired_state", "approved_version", "approved_sha512"])
    .where("name", "=", caller.extension)
    .forShare()
    .executeTakeFirst();
  if (install !== undefined && install.desired_state !== "enabled")
    return notEnabled(caller.extension);
  if (!(await isExtensionEnabled(host.db, orgId, caller.extension)))
    return notEnabled(caller.extension);
  const own = await instanceRevision(host.db, caller.extension, {
    ...(caller.sha256 !== undefined && { sha256: caller.sha256 }),
    ...(caller.revision !== undefined && { revision: caller.revision }),
  });
  if (own === undefined) return null;
  if (own === null || !(await grantCoversHostServiceLocked(host.db, own, service)))
    return hostKeyRevoked(caller.extension, service);
  const approved =
    install?.approved_version != null && install.approved_sha512 != null
      ? {
          plugin: caller.extension,
          version: install.approved_version,
          sha512: install.approved_sha512,
        }
      : undefined;
  if (
    approved !== undefined &&
    (approved.version !== own.version || approved.sha512 !== own.sha512) &&
    // the same test as the stops owed on grant changes (#2278 M1)
    !(await grantCoversHostServiceLocked(host.db, approved, service))
  )
    return hostKeyDropped(caller.extension, service);
  return null;
}

/**
 * After a start or a found running service: when it may not run now (the extension switched off,
 * the host key revoked, or a promotion dropped it while the machine worked), the placement is
 * marked owed and its delivery owed, so the stop is never lost.
 */
export async function oweIfOff(
  host: HostServiceHost,
  caller: DeviceAccessCaller,
  a: Admitted,
  service: string,
): Promise<void> {
  if ((await host.startRefusal(caller, a.orgId, service)) === null) return;
  await host.oweStop(a.orgId, a.deviceId, caller.extension, service);
}

export async function oweStopTx(
  host: HostServiceHost,
  orgId: string,
  deviceId: string,
  extension: string,
  service: string,
  exact?: string,
): Promise<void> {
  const rows = await host.db
    .updateTable("device_host_services")
    .set({ stop_owed_at: sql<Date>`now()` as unknown as Date })
    .where("org_id", "=", orgId)
    .where("device_id", "=", deviceId)
    .where("extension", "=", extension)
    .where("service", "=", service)
    .$if(!!exact, (q) => q.where("placement_id", "=", exact ?? ""))
    .returning(markedHost)
    .execute();
  await stopHostTrees(host.db, host.outbox, rows);
  const mark = latestMark(rows);
  if (mark !== null)
    await oweHostServicesDelivery(host.outbox, { orgId, deviceId, extension }, mark);
}

/** Deletes the placement (a confirmed stop, or a start refused before anything ran). */
export async function unplaceTx(
  host: HostServiceHost,
  a: Admitted,
  extension: string,
  service: string,
  placementId: string,
): Promise<void> {
  await lockHostDevice(host.db, host.authority, a);
  // Refusal before dispatch cannot discard a previous possible send.
  if (deviceServiceId(extension, service) === LOCAL_SERVICE) {
    const p = await readPlacement(host, { ...a, extension, service }, true);
    if (p?.status === "installing" && p.rotation_from === null && p.install_dispatched_at !== null)
      return;
  }
  const deleted = await host.db
    .deleteFrom("device_host_services")
    .where("org_id", "=", a.orgId)
    .where("device_id", "=", a.deviceId)
    .where("extension", "=", extension)
    .where("service", "=", service)
    .where("placement_id", "=", placementId)
    .where("stop_owed_at", "is", null)
    .executeTakeFirst();
  if (deleted.numDeletedRows > 0n)
    await forgetHostStart(host.db, { orgId: a.orgId, deviceId: a.deviceId, extension, service });
}

/**
 * Removes the intent row of a start the owner denied: only this placement's row with no start
 * recorded and no stop owed (a running service's row, or one whose stop is owed, stays).
 */
export async function unplaceUnstartedTx(
  host: HostServiceHost,
  a: Admitted,
  extension: string,
  service: string,
  placementId: string,
): Promise<void> {
  await lockHostDevice(host.db, host.authority, a);
  await requireCurrentAttempt(host, a, placementId);
  const key = { orgId: a.orgId, deviceId: a.deviceId, extension, service };
  if (a.attempt?.ordinaryLocal) {
    const p = await readPlacement(host, key, true);
    if (p?.status !== "installing") return;
    // A retry refusal says nothing about earlier sends. Preserve the intent and
    // marker, but report the actual result of the latest attempt.
    if (!a.attempt.first) return recordHostStart(host.db, key, placementId, "denied");
  }
  const deleted = await host.db
    .deleteFrom("device_host_services")
    .where("org_id", "=", a.orgId)
    .where("device_id", "=", a.deviceId)
    .where("extension", "=", extension)
    .where("service", "=", service)
    .where("placement_id", "=", placementId)
    .where("digest", "is", null)
    .where("started_at", "is", null)
    .where("stop_owed_at", "is", null)
    .executeTakeFirst();
  if (a.attempt?.ordinaryLocal && deleted.numDeletedRows > 0n) {
    // requireCurrentAttempt already locked this generation and exact microsecond.
    await host.db
      .updateTable("device_service_placements")
      .set({ install_dispatched_at: null })
      .where("org_id", "=", a.orgId)
      .where("placement_id", "=", placementId)
      .execute();
  }
  await recordHostStart(
    host.db,
    { orgId: a.orgId, deviceId: a.deviceId, extension, service },
    placementId,
    "denied",
  );
}

/**
 * One audit row per new process: whichever call saw the start first writes it (a check, then
 * the insert, as `device.service_started` does), in one transaction.
 */
export async function auditStartTx(
  host: HostServiceHost,
  caller: DeviceAccessCaller,
  a: Admitted,
  service: string,
  serviceId: string,
  digest: string,
  started: DeviceServiceStatus,
): Promise<void> {
  if (started.startedAt !== null) {
    const seen = await host.db
      .selectFrom("audit_events")
      .select("id")
      .where("org_id", "=", a.orgId)
      .where("action", "=", HOST_SERVICE_STARTED_ACTION)
      .where("target", "=", a.deviceId)
      .where(sql<string>`detail->>'serviceId'`, "=", serviceId)
      .where(sql<string>`detail->>'startedAt'`, "=", started.startedAt)
      // the start just happened: the (org_id, at) index keeps the range tiny
      .where("at", ">=", sql<Date>`now() - interval '10 minutes'`)
      .executeTakeFirst();
    if (seen !== undefined) return;
  }
  await audit(host.db, {
    actorAccountId: a.accountId,
    orgId: a.orgId,
    action: HOST_SERVICE_STARTED_ACTION,
    target: a.deviceId,
    detail: {
      deviceId: a.deviceId,
      extension: caller.extension,
      service,
      digest,
      serviceId,
      startedAt: started.startedAt,
    },
  });
}
