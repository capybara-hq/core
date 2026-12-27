import { sql } from "kysely";
import { audit } from "../../identity/audit.js";
import type { KernelDb } from "../../infra/database/kernel-db.js";
import { SandboxLockLostError } from "../leases.js";
import type { SandboxUseContext } from "../use-context.js";
import type { Entered, Patch, ServiceStart } from "./types.js";

/** Runs inside `SandboxService.recordServiceStarted` (`@Transactional()`). */
export async function recordServiceStartedTx(
  db: KernelDb,
  { orgId, deviceId, actor }: SandboxUseContext,
  e: Entered,
  start: ServiceStart,
): Promise<void> {
  // Lock the generation through commit, serializing duplicate receipts for this device.
  const current = await db
    .selectFrom("device_instances")
    .select("device_id")
    .where("org_id", "=", orgId)
    .where("device_id", "=", deviceId)
    .where("status", "=", "running")
    .where("generation", "=", e.generation)
    .where(sql<Date>`date_trunc('milliseconds', created_at)`, "=", new Date(e.createdAt))
    .forUpdate()
    .executeTakeFirst();
  if (!current || e.lease.signal.aborted) throw new SandboxLockLostError(deviceId, "generation");
  const intent = await db
    .selectFrom("audit_events")
    .select(["actor_account_id", "detail"])
    .where("org_id", "=", orgId)
    .where("target", "=", deviceId)
    .where("action", "=", "device.service_launch_authorized")
    .where("id", "=", start.intentId)
    .where("actor_account_id", "=", actor.accountId)
    .where(sql<string>`detail->>'decision'`, "=", "allow")
    .where(sql<string>`detail->>'serviceId'`, "=", start.serviceId)
    .where(sql<string>`detail->>'filesDigest'`, "=", start.filesDigest)
    .forShare()
    .executeTakeFirstOrThrow();
  const seen = await db
    .selectFrom("audit_events")
    .select("id")
    .where("org_id", "=", orgId)
    .where("target", "=", deviceId)
    .where("action", "=", "device.service_started")
    .where(sql<string>`detail->>'serviceId'`, "=", start.serviceId)
    .where((eb) =>
      eb.or([
        eb(sql<string>`detail->>'intentId'`, "=", start.intentId),
        eb(sql<string>`detail->>'startedAt'`, "=", start.startedAt),
      ]),
    )
    .executeTakeFirst();
  if (seen) return;
  await audit(db.db, {
    orgId,
    actorAccountId: intent.actor_account_id,
    action: "device.service_started",
    target: deviceId,
    detail: { ...(intent.detail as Record<string, unknown>), ...start },
  });
  if (e.lease.signal.aborted) throw new SandboxLockLostError(deviceId);
}

/** Runs inside `SandboxService.touchStream` (`@Transactional()`). */
export function touchStreamTx(db: KernelDb, deviceId: string, orgId: string) {
  return db
    .updateTable("device_instances")
    .set({ last_used_at: sql<Date>`GREATEST(last_used_at, now())` })
    .where("device_id", "=", deviceId)
    .where("org_id", "=", orgId)
    .where("status", "=", "running")
    .execute();
}

/** Runs inside `SandboxService.markFilesLost` (`@Transactional()`). */
export function markFilesLostTx(db: KernelDb, env: string, createdAt: number) {
  // org-filter: instance selected by the holder under its device lease or the maintenance sweep
  return db
    .updateTable("device_instances")
    .set((eb) => ({ fs_status: "lost", generation: eb("generation", "+", 1) }))
    .where("device_id", "=", env)
    .where("fs_status", "=", "ready")
    .where(sql<Date>`date_trunc('milliseconds', created_at)`, "=", new Date(createdAt))
    .execute();
}

/** Runs inside `SandboxService.claimSharedGeneration` (`@Transactional()`). */
export function claimSharedGenerationTx(
  db: KernelDb,
  env: string,
  orgId: string,
  generation: number,
) {
  return db
    .updateTable("device_instances")
    .set((eb) => ({ generation: eb("generation", "+", 1) }))
    .where("device_id", "=", env)
    .where("org_id", "=", orgId)
    .where("generation", "=", generation)
    .returning("generation")
    .executeTakeFirst();
}

/** Runs inside `SandboxService.touchInstance` (`@Transactional()`). */
export function touchInstanceTx(db: KernelDb, env: string) {
  // org-filter: instance selected by the holder under its device lease or the maintenance sweep
  return db
    .updateTable("device_instances")
    .set({ last_used_at: sql<Date>`GREATEST(last_used_at, now())` })
    .where("device_id", "=", env)
    .where("status", "=", "running")
    .execute();
}

/** Runs inside `SandboxService.markSweepFailure` (`@Transactional()`). */
export function markSweepFailureTx(db: KernelDb, deviceId: string) {
  // org-filter: instance selected by the holder under its device lease or the maintenance sweep
  return db
    .updateTable("device_instances")
    .set({ sweep_failed_at: sql<Date>`now()` })
    .where("device_id", "=", deviceId)
    .execute();
}

/** Runs inside `SandboxService.applyGeneration` (`@Transactional()`). */
export function applyGenerationTx(db: KernelDb, id: string, generation: number, set: Patch) {
  // org-filter: instance selected by the holder under its device lease or the maintenance sweep
  return db
    .updateTable("device_instances")
    .set({ ...set, generation: generation + 1 })
    .where("device_id", "=", id)
    .where("generation", "=", generation)
    .returning("created_at")
    .executeTakeFirst();
}

/** Runs inside `SandboxService.reserveInstance` (`@Transactional()`). */
export function reserveInstanceTx(db: KernelDb, id: string, orgId: string, provider: string) {
  return db
    .insertInto("device_instances")
    .columns(["device_id", "org_id", "provider", "status"])
    .expression((eb) =>
      eb
        .selectFrom("devices")
        .select((e) => [
          "devices.id",
          "devices.org_id",
          e.val(provider).as("provider"),
          e.val("creating").as("status"),
        ])
        .where("devices.id", "=", id)
        .where("devices.org_id", "=", orgId)
        .where("devices.deleted_at", "is", null),
    )
    .onConflict((oc) => oc.column("device_id").doNothing())
    .execute();
}

/** Runs inside `SandboxService.raiseGeneration` (`@Transactional()`). */
export function raiseGenerationTx(db: KernelDb, id: string, generation: number, current: number) {
  // org-filter: instance selected by the holder under its device lease or the maintenance sweep
  return db
    .updateTable("device_instances")
    .set({ generation: current + 1 })
    .where("device_id", "=", id)
    .where("generation", "=", generation)
    .executeTakeFirst();
}
