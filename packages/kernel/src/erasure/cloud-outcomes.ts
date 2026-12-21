import { randomUUID } from "node:crypto";
import { Inject, Injectable } from "@nestjs/common";
import { type Selectable, sql } from "kysely";
import type {
  CleanupIdentity,
  DeviceCleanupDigestsTable,
  DeviceProviderAllocationsTable,
  KernelSchemaDb,
  OrphanReason,
} from "../db/kernel-schema.js";
import { audit } from "../identity/audit.js";
import { SuperAdminLock } from "../identity/super-admin.js";
import { afterCommit } from "../infra/database/after-commit.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { asPlatform, currentScope } from "../infra/database/org-scope.js";
import { currentStore, TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { kernelMeter } from "../infra/metrics/kernel-metrics.js";

export type RecoveryKey = Selectable<DeviceCleanupDigestsTable>;
type Outcome = "abandoned_unresolved" | "abandoned" | "deleted" | "no_effect";
export async function cloudOutcome(db: KernelSchemaDb, outcome: Outcome, count = 1) {
  if (!count) return;
  // org-filter: deployment-wide erasure events carry no identities.
  await asPlatform("Count cloud cleanup outcomes", () =>
    audit(db, { action: "device.cloud_erasure", detail: { outcome, count } }),
  );
  afterCommit(() =>
    kernelMeter().createCounter("capybara.device.cloud_erasure").add(count, { outcome }),
  );
}

type Engine = Pick<CleanupIdentity, "provider" | "deployment_id" | "engine_id">;
export type Orphan =
  | (CleanupIdentity & { cleanup_resource_id?: undefined })
  | (Engine & { cleanup_resource_id: string; allocation_id?: undefined });

/** Writes one orphan record with its own expiry, in the caller's platform transaction. A record
 * already listed for the same allocation or resource is kept as it is: the insert does nothing on
 * either unique key (a read could not see a record past the 720 h window that RLS hides), and only
 * a new record gets its expiry, whose reference is checked at commit. */
export async function recordOrphan(db: KernelSchemaDb, reason: OrphanReason, orphan: Orphan) {
  if (currentScope()?.kind !== "platform" || !currentStore())
    throw new Error("Missing cleanup transaction");
  const engine = {
    orphan_id: randomUUID(),
    reason,
    provider: orphan.provider,
    deployment_id: orphan.deployment_id,
    engine_id: orphan.engine_id,
  };
  const written = await db
    .insertInto("device_orphan_records")
    .values(
      orphan.cleanup_resource_id === undefined
        ? {
            ...engine,
            allocation_id: orphan.allocation_id,
            cleanup_resource_id: null,
            instance_generation: orphan.instance_generation,
            resource_role: orphan.resource_role,
            created_at: orphan.created_at,
          }
        : {
            ...engine,
            allocation_id: null,
            cleanup_resource_id: orphan.cleanup_resource_id,
            instance_generation: null,
            resource_role: null,
            created_at: null,
          },
    )
    .onConflict((oc) => oc.doNothing())
    // RETURNING would require the read policy before this insert's expiry row exists.
    .executeTakeFirstOrThrow();
  if (written.numInsertedOrUpdatedRows === 0n) return;
  await db.insertInto("device_orphan_expiry").values({ orphan_id: engine.orphan_id }).execute();
}

/** Caller holds the exact deployment row lock. The registration digest survives the cascade.
 * Abandoning a lookup lists its allocation, abandoning recovery lists its resource (§3.4). */
export async function retireCloud(
  db: KernelSchemaDb,
  key: RecoveryKey,
  outcome: Outcome,
  reason?: OrphanReason,
) {
  if (currentScope()?.kind !== "platform" || !currentStore())
    throw new Error("Missing cleanup transaction");
  if (outcome === "abandoned_unresolved") {
    const lookup = await db
      .selectFrom("device_cleanup_lookups")
      .select([
        "allocation_id",
        "provider",
        "deployment_id",
        "engine_id",
        "instance_generation",
        "resource_role",
        "created_at",
      ])
      .where("key_version", "=", key.key_version)
      .where("digest", "=", key.digest)
      .executeTakeFirstOrThrow();
    await recordOrphan(db, reason ?? "erasure_unresolved", lookup);
  }
  if (outcome === "abandoned") {
    const resource = await db
      .selectFrom("device_cleanup_resources")
      .select(["provider", "deployment_id", "engine_id", "engine_resource_id"])
      .where("key_version", "=", key.key_version)
      .where("digest", "=", key.digest)
      .executeTakeFirstOrThrow();
    await recordOrphan(db, reason ?? "erasure_abandoned", {
      provider: resource.provider,
      deployment_id: resource.deployment_id,
      engine_id: resource.engine_id,
      cleanup_resource_id: resource.engine_resource_id,
    });
  }
  const lookup = outcome === "abandoned_unresolved" || outcome === "no_effect";
  await db
    .deleteFrom(lookup ? "device_cleanup_lookups" : "device_cleanup_resources")
    .where("key_version", "=", key.key_version)
    .where("digest", "=", key.digest)
    .returning("key_version")
    .executeTakeFirstOrThrow();
  // Cluster loss has one operator audit with the counts for both kinds of work.
  if (reason !== "cluster_lost") await cloudOutcome(db, outcome);
}

@Injectable()
export class CloudAbandonment {
  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(SuperAdminLock) private readonly admins: SuperAdminLock,
  ) {}
  @Transactional()
  async abandon(accountId: string, key: RecoveryKey, generation: string) {
    if (currentScope()?.kind !== "platform") throw new Error("Missing platform scope");
    await this.admins.lockAndAuthorize(accountId);
    for (const table of ["device_cleanup_lookups", "device_cleanup_recovery"] as const) {
      const row = await this.db
        .selectFrom(table)
        .select("phase")
        .where("key_version", "=", key.key_version)
        .where("digest", "=", key.digest)
        .where("claim_generation", "=", generation)
        .forUpdate()
        .executeTakeFirst();
      if (!row) continue;
      await retireCloud(
        this.db.db,
        key,
        row.phase === "lookup" ? "abandoned_unresolved" : "abandoned",
      );
      await audit(this.db.db, { action: "device.cloud_erasure_abandonment", detail: { count: 1 } });
      return true;
    }
    return false;
  }
}

export async function strandAllocation(
  kdb: KernelDb,
  allocation: Selectable<DeviceProviderAllocationsTable>,
  reason: "key_revoked" | "cluster_lost",
) {
  const db = kdb.db;
  await kdb
    .updateTable("device_provider_allocations")
    .set({ state: "retired" })
    .where("org_id", "=", allocation.org_id)
    .where("allocation_id", "=", allocation.allocation_id)
    .execute();
  await kdb
    .updateTable("device_provider_stop_evidence")
    .set({ retired_at: sql`clock_timestamp()` })
    .where("org_id", "=", allocation.org_id)
    .where("allocation_id", "=", allocation.allocation_id)
    .where("settled_at", "is", null)
    .where("retired_at", "is", null)
    .execute();
  await kdb
    .updateTable("devices")
    .set({ engine_unauthorized_at: sql`coalesce(engine_unauthorized_at, clock_timestamp())` })
    .where("org_id", "=", allocation.org_id)
    .where("id", "=", allocation.device_id)
    .execute();
  const engine = {
    provider: allocation.provider as "device-docker" | "device-e2b" | "device-kubernetes",
    deployment_id: allocation.deployment_id,
    engine_id: allocation.engine_id,
  };
  await recordOrphan(db, reason, {
    ...engine,
    allocation_id: allocation.allocation_id,
    instance_generation: allocation.instance_generation,
    resource_role: allocation.resource_role as CleanupIdentity["resource_role"],
    created_at: allocation.created_at,
  });
  if (allocation.engine_resource_id)
    await recordOrphan(db, reason, {
      ...engine,
      cleanup_resource_id: allocation.engine_resource_id,
    });
}
