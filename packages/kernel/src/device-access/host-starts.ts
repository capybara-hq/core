import { sql } from "kysely";
import type { KernelSchemaDb } from "../db/kernel-schema.js";

/** A host service on one device: the key of its latest start outcome. */
export type HostStartKey = { orgId: string; deviceId: string; extension: string; service: string };

export type HostStartState = "waiting" | "denied" | "running";

/**
 * Records the latest start outcome of a host service (`device_host_service_starts`), replacing
 * the previous one. The caller runs it in the transaction that records the start's step, under the
 * device lock.
 */
export async function recordHostStart(
  db: KernelSchemaDb,
  k: HostStartKey,
  placementId: string,
  state: HostStartState,
): Promise<void> {
  await db
    .insertInto("device_host_service_starts")
    .values({
      org_id: k.orgId,
      device_id: k.deviceId,
      extension: k.extension,
      service: k.service,
      placement_id: placementId,
      state,
      at: sql<Date>`clock_timestamp()`,
    })
    .onConflict((oc) =>
      oc.columns(["device_id", "extension", "service"]).doUpdateSet({
        placement_id: placementId,
        state,
        at: sql<Date>`clock_timestamp()`,
      }),
    )
    .execute();
}

/** Deletes a host service's start outcome, in the transaction that deletes its row after a stop. */
export async function forgetHostStart(db: KernelSchemaDb, k: HostStartKey): Promise<void> {
  await db
    .deleteFrom("device_host_service_starts")
    .where("org_id", "=", k.orgId)
    .where("device_id", "=", k.deviceId)
    .where("extension", "=", k.extension)
    .where("service", "=", k.service)
    .execute();
}
