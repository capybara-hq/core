import { randomUUID } from "node:crypto";
import type { KernelDb } from "../infra/database/kernel-db.js";
import { asPlatform, currentScope } from "../infra/database/org-scope.js";
import { currentStore } from "../infra/database/transaction-host.js";

interface Reservation {
  e2b_template_alias?: string;
  e2b_template_id?: string;
  e2b_timeout_seconds?: number;
  docker_disk_mb?: number;
  org_id: string;
  device_id: string;
  provider: string;
  deployment_id: string;
  engine_id: string;
  profile_digest: string;
  resource_role: string;
  instance_generation: string;
  fence: number;
  credential_origin: "org" | "platform" | "keyless";
  cleanup_credential_ref: string | null;
  parent_fs_allocation_id: string | null;
  /** The allocation id when the caller already holds it (an E2B create binds its call to it). */
  allocation_id?: string;
}

/** A platform pin names a retained version that exists and is not retired. The share lock holds
 * until commit, so a concurrent retire waits and then sees this allocation (§3.1, E1). */
async function requireLiveVersion(db: KernelDb, version: string) {
  // org-filter: deployment-wide retained versions carry no org; the read names one version id.
  const row = await asPlatform("device credential pin check", () =>
    db
      .selectFrom("device_cleanup_credentials")
      .select("retired_at")
      .where("version_id", "=", version)
      .forShare()
      .executeTakeFirst(),
  );
  if (!row || row.retired_at !== null) throw new Error("Device credential version unavailable");
}

/** The host owns the lifecycle UUID and stores it with the recovery intent.
 * Reserve in that same transaction. Only its committed winner may start a create.
 * A replay reconciles the original allocation, even after a lost response. */
export async function reserveDeviceAllocation(db: KernelDb, input: Reservation) {
  const scope = currentScope();
  if (!currentStore() || scope?.kind !== "org" || scope.orgId !== input.org_id)
    throw new Error("Device allocation requires its org transaction");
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
    credential_origin,
    cleanup_credential_ref,
    parent_fs_allocation_id,
  } = input;
  if (credential_origin === "platform") {
    if (!cleanup_credential_ref) throw new Error("Device credential version unavailable");
    await requireLiveVersion(db, cleanup_credential_ref);
  }
  const key = { org_id, device_id, provider, instance_generation, resource_role };
  const inserted = await db
    .insertInto("device_provider_allocations")
    .values({
      ...key,
      allocation_id: input.allocation_id ?? randomUUID(),
      e2b_template_alias: input.e2b_template_alias ?? null,
      e2b_template_id: input.e2b_template_id ?? null,
      e2b_timeout_seconds: input.e2b_timeout_seconds ?? null,
      docker_disk_mb: input.docker_disk_mb ?? null,
      deployment_id,
      engine_id,
      profile_digest,
      fence,
      credential_origin,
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
  const row = await db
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
    row.e2b_template_alias !== (input.e2b_template_alias ?? null) ||
    row.e2b_template_id !== (input.e2b_template_id ?? null) ||
    row.e2b_timeout_seconds !== (input.e2b_timeout_seconds ?? null) ||
    row.docker_disk_mb !== (input.docker_disk_mb ?? null) ||
    Number(row.fence) !== fence ||
    row.credential_origin !== credential_origin ||
    row.cleanup_credential_ref !== cleanup_credential_ref ||
    row.parent_fs_allocation_id !== parent_fs_allocation_id ||
    (input.allocation_id !== undefined && row.allocation_id !== input.allocation_id)
  )
    throw new Error("Device allocation mismatch");
  return { created: false, row };
}
