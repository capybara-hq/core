import {
  DeviceAccessError,
  deviceServiceId,
  isDeviceOfflineError,
  parseHostServiceStop,
} from "@capybara-hq/plugin-sdk";
import { sql } from "kysely";
import { ApiError } from "../../errors.js";
import { withOrgScope } from "../../infra/database/org-scope.js";
import { WORKER_AUTHORITY } from "../../sandbox/device-call-authority.js";
import { LOCAL_DEVICE_PROVIDER } from "../../sandbox/local-device-provider.js";
import type { ProviderEmergencyStop } from "../../sandbox/provider-emergency-stop.js";
import { SandboxProviderUnreachableError } from "../../sandbox/unreachable.js";
import type { SandboxUseContext } from "../../sandbox/use-context.js";
import type { DeviceAccessCaller } from "../device-access.service.js";
import { lockHostDevice } from "../host-gate.js";
import { restarting } from "../host-intents.js";
import type { PlacementKey } from "../host-placements.js";
import { type HostServicesStopJobData, owedMarkMicros } from "../host-service-stop.js";
import { HOST_STOP_REOWE_AFTER_MS } from "../host-service-stop-sweep.js";
import { forgetHostStart } from "../host-starts.js";
import { HOST_SCOPE_TEXT } from "../scope-text.js";
import { admitCall, assertDeclared } from "./admission.js";
import {
  isProviderRefusal,
  PLACEMENT_LOCK_TTL_MS,
  PLACEMENT_LOCK_WAIT_MS,
  placementLockKey,
  requireHostServices,
  STOP_JOB_DEVICE_TIMEOUT_MS,
} from "./errors.js";
import { readPlacement } from "./placements.js";
import { HostStopRefusal, recoveryWriter } from "./recovery.js";
import {
  type HostAt,
  type HostServiceHost,
  type OwedStopRow,
  type StopOriginAck,
  type StopOriginResult,
  useOf,
} from "./types.js";

/**
 * Stops the host service on the person's machine; a service that is not running is no error.
 * No gate: a stop is always admitted for the person's own device. The placement row goes once
 * the machine confirmed the stop.
 */
export async function stopHostService(
  host: HostServiceHost,
  caller: DeviceAccessCaller,
  at: HostAt,
  service: string,
): Promise<void> {
  await assertDeclared(host, caller, service);
  const a = await admitCall(host, caller, host.resolveAt(at, caller.extension), { gate: false });
  if (a.call || !a.live()) throw new DeviceAccessError("invalid_request", HOST_SCOPE_TEXT);
  const key = { orgId: a.orgId, deviceId: a.deviceId, extension: caller.extension, service };
  const original = await readPlacement(host, key);
  if (!original || original.status === "stopped") return;
  await host.withPlacement(a, caller.extension, service, async () => {
    if (!a.live()) throw new DeviceAccessError("invalid_request", HOST_SCOPE_TEXT);
    await host.oweStop(a.orgId, a.deviceId, caller.extension, service, original.placement_id);
    await host.stopExact({ ...key, placementId: original.placement_id }, a.use);
  });
}

/** Retires a sealed placement under its placement lock as the kernel worker. */
export async function retirePlacement(
  host: HostServiceHost,
  k: PlacementKey,
  accountId: string,
  verifyOnly = false,
): Promise<boolean> {
  return host.locks.run(
    placementLockKey(k.deviceId, k.extension, k.service),
    { ttlMs: PLACEMENT_LOCK_TTL_MS, waitMs: PLACEMENT_LOCK_WAIT_MS },
    async () => {
      if (!verifyOnly && !(await host.changeStatus(k, "retiring"))) return false;
      // the retirement is the kernel's own stop: the worker's, on the allowlist
      await host.stopExact(k, useOf(k.orgId, accountId, k.deviceId, null, WORKER_AUTHORITY));
      return verifyOnly || host.changeStatus(k, "retired");
    },
  );
}

/** Both the send and acknowledgment are fenced against settlement and replacement. */
export async function stopOriginTx(
  host: HostServiceHost,
  k: PlacementKey,
  ack?: StopOriginAck,
  owed?: string,
  active?: () => void,
): Promise<StopOriginResult> {
  await lockHostDevice(host.db, host.authority, k);
  // An echoed machine ID cannot settle detached work. Require the placement's
  // original enrollment to remain active under the same locks on send and reply.
  const p = await host.db
    .selectFrom("device_service_placements as p")
    .innerJoin("device_machines as m", (j) =>
      j
        .onRef("m.org_id", "=", "p.org_id")
        .onRef("m.device_id", "=", "p.device_id")
        .onRef("m.account_id", "=", "p.account_id")
        .onRef("m.id", "=", "p.machine_id"),
    )
    .select(["p.machine_id", "p.status", "p.install_dispatched_at", "p.epoch", "p.account_id"])
    .select(sql<boolean>`p.next_spec ? 'recovery'`.as("recovering"))
    .select(sql<string>`m.consent->>'epoch'`.as("live_epoch"))
    .where("p.org_id", "=", k.orgId)
    .where("p.device_id", "=", k.deviceId)
    .where("p.extension", "=", k.extension)
    .where("p.service", "=", k.service)
    .where("p.placement_id", "=", k.placementId)
    .where("m.revoked_at", "is", null)
    .forUpdate("p")
    .executeTakeFirst();
  if (
    !p ||
    // Dispatched work belongs to its original enrollment even when consent revisions advance.
    ((active || p.install_dispatched_at !== null) && p.live_epoch !== p.epoch) ||
    (ack &&
      (ack.machineId !== p.machine_id || ack.epoch !== p.epoch || ack.accountId !== p.account_id))
  )
    throw restarting();
  const pending = await host.db
    .selectFrom("device_work_bindings")
    .select("id")
    .where("org_id", "=", k.orgId)
    .where("placement_id", "=", k.placementId)
    .where("status", "!=", "stopped")
    .executeTakeFirst();
  if (pending) throw restarting();
  const row = await host.db
    .selectFrom("device_host_services")
    .select(["placement_id", owedMarkMicros.as("mark")])
    .where("org_id", "=", k.orgId)
    .where("device_id", "=", k.deviceId)
    .where("extension", "=", k.extension)
    .where("service", "=", k.service)
    .forUpdate()
    .executeTakeFirst();
  if (row && row.placement_id !== k.placementId) throw restarting();
  const mark = row?.mark ?? null;
  if (owed !== undefined && owed !== mark)
    return {
      machineId: p.machine_id,
      epoch: p.epoch,
      accountId: p.account_id,
      mark,
      unsent: false,
    };
  const unsent = p.install_dispatched_at === null;
  if (ack && ack.mark !== mark) throw restarting();
  // Owner retirement can also produce "retired". Only a matching device reply
  // permits a changed ordinary installation to continue automatically.
  if (ack && p.recovering) {
    await recoveryWriter(host.db, k.placementId);
    await host.db
      .updateTable("device_service_placements")
      .set({
        next_spec: sql`jsonb_set(next_spec,'{recovery,stoppedPlacement}',to_jsonb(placement_id))`,
      })
      .where("org_id", "=", k.orgId)
      .where("placement_id", "=", k.placementId)
      .where(sql<boolean>`next_spec ? 'recovery'`)
      .execute();
  }
  if ((ack || unsent) && row) {
    await host.db
      .deleteFrom("device_host_services")
      .where("org_id", "=", k.orgId)
      .where("device_id", "=", k.deviceId)
      .where("placement_id", "=", k.placementId)
      .execute();
    await forgetHostStart(host.db, k);
  }
  if ((ack || unsent) && (mark !== null || p.status === "ready" || p.status === "installing")) {
    // Ordinary stops do not authorize automatic replacement. Keep the generation fence.
    await host.db
      .updateTable("device_service_placements")
      .set({ status: "stopped", rotation_from: null, updated_at: sql<Date>`clock_timestamp()` })
      .where("org_id", "=", k.orgId)
      .where("placement_id", "=", k.placementId)
      .execute();
  }
  active?.();
  return { machineId: p.machine_id, epoch: p.epoch, accountId: p.account_id, mark, unsent };
}

export async function stopExactService(
  host: HostServiceHost,
  k: PlacementKey,
  use: SandboxUseContext,
  owed?: string,
  emergency?: ProviderEmergencyStop,
): Promise<void> {
  if (emergency && owed && (await emergency.e2bHost(k, owed))) return;
  const origin = await host.stopOrigin(k, undefined, owed);
  if (origin.unsent || (owed !== undefined && origin.mark !== owed)) return;
  const expected = {
    service: deviceServiceId(k.extension, k.service),
    machineId: origin.machineId,
    placementId: k.placementId,
  };
  const normal = async (signal: AbortSignal) => {
    if (await host.sandbox.stopSuspendedLocalHost(use, expected, signal)) return;
    await host.sandbox.withDeviceServices(
      use,
      requireHostServices,
      async (h, p, sig) => {
        if (!p.stopHostService) throw restarting();
        parseHostServiceStop(await p.stopHostService(h, { ...expected }, sig), expected);
      },
      signal,
    );
  };

  if (emergency && owed) {
    const startedAt = performance.now();
    const device = await host.db
      .selectFrom("devices")
      .select(["provider", sql<Date>`clock_timestamp()`.as("sampled_at")])
      .where("org_id", "=", k.orgId)
      .where("id", "=", k.deviceId)
      .where("owner_account_id", "=", origin.accountId)
      .executeTakeFirstOrThrow();
    if (device.provider === LOCAL_DEVICE_PROVIDER) {
      const clock = {
        startedAt,
        sampled_at: device.sampled_at,
        stop_owed_at: new Date(Number(BigInt(owed) / 1000n)),
      };
      if (!host.providers.forDevice(device.provider) || !(await emergency.control(clock, normal))) {
        await emergency.local(
          clock,
          `host-${k.placementId}-${owed}`,
          async () => {
            const live = await host.stopOrigin(k, undefined, owed);
            if (
              live.unsent ||
              live.mark !== owed ||
              live.epoch !== origin.epoch ||
              live.accountId !== origin.accountId ||
              live.machineId !== origin.machineId
            )
              throw restarting();
            return {
              orgId: k.orgId,
              deviceId: k.deviceId,
              accountId: live.accountId,
              machineId: live.machineId,
              epoch: live.epoch,
              obligation: { kind: "stopHostService", ...expected },
            };
          },
          async (active) => {
            active();
            await host.stopOrigin(k, origin, undefined, active);
          },
        );
        return;
      }
    } else await normal(AbortSignal.timeout(STOP_JOB_DEVICE_TIMEOUT_MS));
  } else {
    try {
      await normal(AbortSignal.timeout(STOP_JOB_DEVICE_TIMEOUT_MS));
    } catch (err) {
      // Only these two exact replies from stopSingleHost reject the target.
      // Pending exit evidence and transport failures can resolve on a later check.
      if (
        err instanceof Error &&
        (err.message === "Unverified host placement" || err.message === "Wrong host enrollment")
      )
        throw new HostStopRefusal(err.message, { cause: err });
      throw err;
    }
  }
  await host.stopOrigin(k, origin);
}

/**
 * The `HOST_SERVICES_STOP_JOB` body: delivers the owed stops `data` narrows to
 * (`device_host_services.stop_owed_at`), each through the machine's provider; a confirmed stop
 * deletes the row. A machine that is away (offline, its provider off or unavailable) keeps its
 * rows owed: its next connect owes the delivery again. A provider that cannot run device
 * services (`capability_missing`) keeps them owed without a retry. Any other failure fails the
 * job after the others were tried, so the queue retries it; the rows stay owed either way, and
 * the sweep (`HostServiceStopSweepJob`) owes them again while the machine stays connected.
 *
 * Deleted and fenced machines retain debt until authenticated settlement.
 */
export async function deliverOwedStopsJob(
  host: HostServiceHost,
  data: HostServicesStopJobData,
  emergency?: ProviderEmergencyStop,
): Promise<void> {
  let q = host.db
    .selectFrom("device_host_services as h")
    .innerJoin("devices as d", (j) =>
      j.onRef("d.id", "=", "h.device_id").onRef("d.org_id", "=", "h.org_id"),
    )
    .select([
      "h.org_id",
      "h.placement_id",
      owedMarkMicros.as("mark"),
      sql<boolean>`h.stop_owed_at > clock_timestamp() - ${HOST_STOP_REOWE_AFTER_MS} * interval '1 millisecond'`.as(
        "recent",
      ),
      "h.device_id",
      "h.extension",
      "h.service",
      "d.owner_account_id",
      "d.deleted_at",
    ])
    .where("h.stop_owed_at", "is not", null);
  if (data.extension !== undefined) q = q.where("h.extension", "=", data.extension);
  if (data.orgId !== undefined) q = q.where("h.org_id", "=", data.orgId);
  if (data.deviceId !== undefined) q = q.where("h.device_id", "=", data.deviceId);
  // every org when the extension was disabled on the deployment (no orgId): the job then runs
  // as the platform (runJob) and delivers each stop in its own org below
  const rows = await q.execute();
  const failed: unknown[] = [];
  for (const r of rows) {
    if (r.deleted_at !== null) continue;
    if (r.owner_account_id === null) continue;
    // an owed stop is the kernel's own work: the worker's, never the owner's
    const use = useOf(r.org_id, r.owner_account_id, r.device_id, null, WORKER_AUTHORITY);
    let err: unknown;
    try {
      // each stop in its device's org (a deployment-wide job reads every org's owed stops)
      err = await withOrgScope(r.org_id, () =>
        host.locks.run(
          placementLockKey(r.device_id, r.extension, r.service),
          { ttlMs: PLACEMENT_LOCK_TTL_MS, waitMs: PLACEMENT_LOCK_WAIT_MS },
          () => deliverOne(host, r, use, emergency),
        ),
      );
    } catch (e) {
      // a placement busy past the wait (a long start) stays owed; the others go on
      err = e;
    }
    if (err !== null) failed.push(err);
  }
  if (failed.length > 0)
    throw new Error(`${failed.length} owed host service stop(s) failed; retried by the queue`, {
      cause: failed[0],
    });
}

/**
 * One owed stop, under its placement lock: read again (an ensure may have delivered it), sent,
 * and the row deleted once the machine confirmed it. Null when delivered or kept owed for an
 * away machine; the error otherwise.
 */
async function deliverOne(
  host: HostServiceHost,
  r: OwedStopRow,
  use: SandboxUseContext,
  emergency?: ProviderEmergencyStop,
): Promise<unknown> {
  if (!r.placement_id) return null;
  try {
    await host.stopExact(
      {
        orgId: r.org_id,
        deviceId: r.device_id,
        extension: r.extension,
        service: r.service,
        placementId: r.placement_id,
      },
      use,
      r.mark,
      emergency,
    );
  } catch (err) {
    // away: the stop stays owed, delivered on the machine's next connect
    if (
      isDeviceOfflineError(err) ||
      err instanceof SandboxProviderUnreachableError ||
      (err instanceof ApiError &&
        (err.code === "device.unavailable" || err.code === "sandbox.unavailable"))
    ) {
      host.log.info("host service stop stays owed until the machine is back", {
        extension: r.extension,
        orgId: r.org_id,
        deviceId: r.device_id,
        service: r.service,
      });
      return null;
    }
    // a provider that cannot run device services never will: no retry, the stop stays owed.
    // Said once per mark: the sweep owes the delivery again every window while the machine
    // stays connected, and those deliveries log at debug only
    if (isProviderRefusal(err, "capability_missing")) {
      const fields = {
        extension: r.extension,
        orgId: r.org_id,
        deviceId: r.device_id,
        service: r.service,
      };
      const msg = "host service stop stays owed: the device's provider cannot stop it";
      if (r.recent) host.log.warn(msg, fields);
      else host.log.debug(msg, fields);
      return null;
    }
    host.log.warn("owed host service stop not delivered", {
      extension: r.extension,
      orgId: r.org_id,
      deviceId: r.device_id,
      service: r.service,
      err,
    });
    return err;
  }
  return null;
}
