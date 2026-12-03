import { Inject, Injectable } from "@nestjs/common";
import { sql } from "kysely";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { asPlatform } from "../infra/database/org-scope.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { LockService } from "../infra/lock/lock.service.js";
import { OutboxService } from "../infra/outbox/outbox.service.js";
import { LockedCron } from "../infra/schedule/locked-cron.decorator.js";
import { KERNEL_LOGGER } from "../infra/tokens.js";
import type { KernelLogger } from "../log.js";
import { enqueueRetention } from "./jobs.js";

@Injectable()
export class RetentionSweep {
  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(OutboxService) private readonly outbox: OutboxService,
    @Inject(KernelConfigService) private readonly config: KernelConfigService,
    @Inject(LockService) readonly lockService: LockService,
    @Inject(KERNEL_LOGGER) readonly log: KernelLogger,
  ) {}

  @LockedCron("*/5 * * * *", { name: "retention-sweep" })
  async sweep() {
    if (!this.config.get().retention.destructiveEnabled) return;
    // org-filter: deployment-wide discovery and recovery across all orgs
    await asPlatform("discover and recover retention work", () => this.discover());
  }

  @Transactional()
  async discover() {
    if (!this.config.get().retention.destructiveEnabled) return;
    const created = await sql<{ id: string; org_id: string | null; generation: number }>`
      INSERT INTO capybara.retention_work (kind,target,org_id)
      SELECT 'org-scan', o.id, o.id FROM (
        SELECT id FROM capybara.orgs o WHERE deleted_at IS NULL AND NOT EXISTS (
          SELECT 1 FROM capybara.retention_work w WHERE w.kind='org-scan' AND w.target=o.id
        ) ORDER BY id LIMIT 32
      ) o
      UNION ALL SELECT 'platform-audit','platform',NULL
      ON CONFLICT (kind,target) DO NOTHING RETURNING id,org_id,generation`.execute(this.db.db);
    for (const row of created.rows) await enqueueRetention(this.outbox, row);
    // An earlier replica may have tombstoned a root without owing purge.
    // Explicit deletion remains actionable even when an age policy cannot be parsed.
    const untracked = await sql<{ id: string; org_id: string; generation: number }>`
      INSERT INTO capybara.retention_work (kind,target,org_id)
      SELECT 'purge', c.id, c.org_id FROM capybara.conversations c
      WHERE c.deleted_at IS NOT NULL AND c.parent_conversation_id IS NULL AND NOT EXISTS (
        SELECT 1 FROM capybara.retention_work w WHERE w.kind='purge' AND w.target=c.id
      )
      ORDER BY c.deleted_at,c.id LIMIT 32
      ON CONFLICT (kind,target) DO NOTHING RETURNING id,org_id,generation`.execute(this.db.db);
    for (const row of untracked.rows) await enqueueRetention(this.outbox, row);

    // Recovery rotates stale job IDs even when a previous BullMQ delivery exhausted its retries
    const recovered = await sql<{ id: string; org_id: string | null; generation: number }>`
      UPDATE capybara.retention_work w SET generation=w.generation+1,due_at=now()
      FROM (SELECT id FROM capybara.retention_work WHERE state<>'done'
        AND due_at < now()-interval '30 minutes' ORDER BY due_at,id LIMIT 32
        FOR UPDATE SKIP LOCKED) stale
      WHERE stale.id=w.id RETURNING w.id,w.org_id,w.generation`.execute(this.db.db);
    for (const row of recovered.rows) await enqueueRetention(this.outbox, row);
  }
}
