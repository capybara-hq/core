import { Inject, Injectable } from "@nestjs/common";
import { type Selectable, sql } from "kysely";
import type { DeviceCleanupDigestsTable, KernelSchemaDb } from "../db/kernel-schema.js";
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

/** Caller holds the exact deployment row lock. The registration digest survives the cascade. */
export async function retireCloud(db: KernelSchemaDb, key: RecoveryKey, outcome: Outcome) {
  if (currentScope()?.kind !== "platform" || !currentStore())
    throw new Error("Missing cleanup transaction");
  if (outcome === "abandoned_unresolved") {
    await sql`INSERT INTO capybara.device_orphan_expiry(allocation_id)
  SELECT allocation_id FROM capybara.device_cleanup_lookups WHERE key_version=${key.key_version} AND digest=${key.digest}`.execute(
      db,
    );
    await sql`INSERT INTO capybara.device_orphan_records
  (allocation_id,provider,deployment_id,engine_id,instance_generation,resource_role,created_at)
  SELECT allocation_id,provider,deployment_id,engine_id,instance_generation,resource_role,created_at
  FROM capybara.device_cleanup_lookups WHERE key_version=${key.key_version} AND digest=${key.digest}`.execute(
      db,
    );
  }
  const lookup = outcome === "abandoned_unresolved" || outcome === "no_effect";
  await db
    .deleteFrom(lookup ? "device_cleanup_lookups" : "device_cleanup_resources")
    .where("key_version", "=", key.key_version)
    .where("digest", "=", key.digest)
    .returning("key_version")
    .executeTakeFirstOrThrow();
  await cloudOutcome(db, outcome);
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
