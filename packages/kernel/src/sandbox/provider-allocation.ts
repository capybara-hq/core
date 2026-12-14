import { randomUUID } from "node:crypto";
import type { Transaction } from "kysely";
import type { KernelDatabase } from "../db/kernel-schema.js";

interface Reservation {
  org_id: string;
  device_id: string;
  provider: string;
  deployment_id: string;
  engine_id: string;
  profile_digest: string;
  resource_role: string;
  instance_generation: string;
  fence: number;
  cleanup_credential_ref: string | null;
  parent_fs_allocation_id: string | null;
}

/** The host owns the lifecycle UUID and stores it with the recovery intent.
 * Reserve in that same transaction. Only its committed winner may start a create.
 * A replay reconciles the original allocation, even after a lost response. */
export async function reserveDeviceAllocation(tx: Transaction<KernelDatabase>, input: Reservation) {
  const {
    org_id,
    device_id,
    provider,
    instance_generation,
    resource_role,
    deployment_id,
    engine_id,
    profile_digest,
    fence,
    cleanup_credential_ref,
    parent_fs_allocation_id,
  } = input;
  const key = { org_id, device_id, provider, instance_generation, resource_role };
  const inserted = await tx
    .insertInto("device_provider_allocations")
    .values({
      ...key,
      allocation_id: randomUUID(),
      deployment_id,
      engine_id,
      profile_digest,
      fence,
      cleanup_credential_ref,
      parent_fs_allocation_id,
    })
    .onConflict((c) =>
      c
        .columns(["org_id", "device_id", "provider", "instance_generation", "resource_role"])
        .doNothing(),
    )
    .returningAll()
    .executeTakeFirst();
  if (inserted) return { created: true, row: inserted };
  const row = await tx
    .selectFrom("device_provider_allocations")
    .selectAll()
    .where("org_id", "=", org_id)
    .where("device_id", "=", device_id)
    .where("provider", "=", provider)
    .where("instance_generation", "=", instance_generation)
    .where("resource_role", "=", resource_role)
    .forUpdate()
    .executeTakeFirst();
  if (
    !row ||
    (row.state !== "reserved" && row.state !== "bound") ||
    row.deployment_id !== deployment_id ||
    row.engine_id !== engine_id ||
    row.profile_digest !== profile_digest ||
    Number(row.fence) !== fence ||
    row.cleanup_credential_ref !== cleanup_credential_ref ||
    row.parent_fs_allocation_id !== parent_fs_allocation_id
  )
    throw new Error("Device allocation mismatch");
  return { created: false, row };
}
