import { Inject, Injectable } from "@nestjs/common";
import { sql } from "kysely";
import { KernelDb } from "../infra/database/kernel-db.js";
import { asPlatform } from "../infra/database/org-scope.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { LockService } from "../infra/lock/lock.service.js";
import { kernelMeter } from "../infra/metrics/kernel-metrics.js";
import { LockedCron } from "../infra/schedule/locked-cron.decorator.js";
import { KERNEL_LOGGER } from "../infra/tokens.js";
import type { KernelLogger } from "../log.js";
import type { RecoveryKey } from "./cloud-outcomes.js";
import { CloudRecovery } from "./cloud-recovery.js";

@Injectable()
export class CloudSweep {
  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(CloudRecovery) private readonly worker: CloudRecovery,
    @Inject(LockService) readonly lockService: LockService,
    @Inject(KERNEL_LOGGER) readonly log: KernelLogger,
  ) {}

  @LockedCron("* * * * *", { name: "device-cloud-recovery" })
  async sweep() {
    try {
      await this.run();
    } finally {
      await this.release();
    }
    // org-filter: deployment-wide registry size including indexes, with no identifiers.
    const {
      rows: [sample],
    } = await asPlatform("measure cleanup registry", () =>
      sql<{ bytes: string }>`
   SELECT pg_total_relation_size('capybara.device_cleanup_digests'::regclass) AS bytes`.execute(
        this.db.db,
      ),
    );
    if (sample)
      kernelMeter()
        .createGauge("capybara.device.cleanup_registry", { unit: "By" })
        .record(Number(sample.bytes));
  }

  async run() {
    // org-filter: deployment-wide wakeups carry no resource selector. A new lease always rechecks the row.
    const { rows } = await asPlatform("recover due cloud erasure", () =>
      sql<RecoveryKey>`
   SELECT key_version,digest FROM (
    SELECT key_version,digest,failures,claim_until,retry_at,staged_at FROM capybara.device_cleanup_recovery
    UNION ALL
    SELECT key_version,digest,failures,claim_until,retry_at,staged_at FROM capybara.device_cleanup_lookups
   ) work
   WHERE coalesce(claim_until,retry_at)<=now() OR failures>=20 OR staged_at<=now()-interval '168 hours'
   ORDER BY staged_at, key_version,digest LIMIT 32`.execute(this.db.db),
    );
    const end = performance.now() + 30000;
    for (const key of rows) {
      if (performance.now() >= end) break;
      await this.worker.run(key, end);
    }
  }

  @Transactional()
  private async release() {
    // org-filter: deployment-wide retained versions are released only after the last reference.
    await asPlatform("release unreferenced cleanup versions", () =>
      sql`DELETE FROM capybara.device_cleanup_credentials WHERE version_id IN (
   SELECT c.version_id FROM capybara.device_cleanup_credentials c
   WHERE NOT EXISTS (SELECT FROM capybara.device_create_intents i WHERE i.platform_version=c.version_id)
   AND NOT EXISTS (SELECT FROM capybara.device_cleanup_recovery r WHERE r.platform_version=c.version_id)
   AND NOT EXISTS (SELECT FROM capybara.device_cleanup_lookups l WHERE l.platform_version=c.version_id)
   ORDER BY c.version_id LIMIT 32 FOR UPDATE SKIP LOCKED)`.execute(this.db.db),
    );
  }
}
