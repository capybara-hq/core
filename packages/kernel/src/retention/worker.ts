import { Inject, Injectable, Module } from "@nestjs/common";
import { type Selectable, sql } from "kysely";
import { ConversationsModule } from "../conversations/conversations.module.js";
import { ConversationsService } from "../conversations/conversations.service.js";
import type { KernelDatabase } from "../db/kernel-schema.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { asPlatform, withOrgScope } from "../infra/database/org-scope.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { OutboxService } from "../infra/outbox/outbox.service.js";
import { modelUsageJobId, USAGE_REPORT_QUEUE } from "../runtime/usage-report-jobs.js";
import { PermissionCeilingWritesModule } from "../sandbox/permission-authority.module.js";
import { PermissionCeilingWrites } from "../sandbox/permission-ceiling-writes.js";
import { enqueueRetention, recordRetentionLoss, retentionJobId } from "./jobs.js";
import { readOrgRetention, readPlatformRetention } from "./policy.js";
import { lockPurgeRoot, prepareConversationBatch, purgeConversationBatch } from "./purge-batch.js";
import {
  RetentionReportObligations,
  RetentionReportObligationsModule,
} from "./report-obligations.js";

const BATCH = 32;
// An empty cursor marks a completed stream while its sibling finishes the same scan.
const END = "";
const DAY = 86_400_000;
const REVISIT = 15 * 60_000;
type Work = Selectable<KernelDatabase["retention_work"]>;
type Preparation = Awaited<ReturnType<typeof prepareConversationBatch>>;
const cutoff = (days: number) => new Date(Date.now() - days * DAY);
/** How long a revoked remembered private host is kept ({@link RetentionWorker}). */
export const REVOKED_PRIVATE_HOST_DAYS = 30;

@Injectable()
export class RetentionWorker {
  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(OutboxService) private readonly outbox: OutboxService,
    @Inject(KernelConfigService) private readonly config: KernelConfigService,
    @Inject(ConversationsService) private readonly conversations: ConversationsService,
    @Inject(PermissionCeilingWrites) private readonly ceilings: PermissionCeilingWrites,
    @Inject(RetentionReportObligations) private readonly reports: RetentionReportObligations,
  ) {}

  async run(workId: string, jobId: string | undefined) {
    if (!this.config.get().retention.destructiveEnabled) return;
    // org-filter: deployment-wide resolution of the owner of an opaque maintenance work ID
    const owner = await asPlatform("resolve retention work owner", () =>
      this.db
        .selectFrom("retention_work")
        .select("org_id")
        .where("id", "=", workId)
        .executeTakeFirst(),
    );
    if (!owner) return;
    const handle = async () => {
      const work = await this.row(workId, owner.org_id).selectAll().executeTakeFirst();
      if (!work || work.state === "done" || retentionJobId(work.id, work.generation) !== jobId)
        return;
      try {
        await this.dispatch(work);
      } catch (error) {
        await this.recordFailure(work);
        throw error;
      }
    };
    if (owner.org_id === null) await asPlatform("sweep platform audit detail", handle);
    else await withOrgScope(owner.org_id, handle);
  }

  @Transactional()
  private async recordFailure(work: Work) {
    await this.db
      .updateTable("retention_work")
      .set({ state: "blocked", blocked_reason: "processing_failed" })
      .where("id", "=", work.id)
      .where("org_id", work.org_id === null ? "is" : "=", work.org_id)
      .where("generation", "=", work.generation)
      .where("state", "!=", "done")
      .execute();
  }

  private async dispatch(work: Work) {
    if (work.kind === "org-scan" && work.org_id !== null) {
      await this.scan(work, work.org_id);
    } else if (work.kind === "platform-audit") {
      await this.platformAudit(work);
    } else if (work.org_id !== null && work.kind === "purge") {
      const target = { orgId: work.org_id, conversationId: work.target };
      const eligible = await this.root(target).select("deleted_at").executeTakeFirst();
      const prepared =
        eligible?.deleted_at && eligible.deleted_at <= cutoff(30)
          ? await prepareConversationBatch(this.db.db, target, this.reports)
          : undefined;
      await this.purge(work, target, prepared);
    }
  }

  private row(id: string, org: string | null) {
    return this.db
      .selectFrom("retention_work")
      .where("id", "=", id)
      .where("org_id", org === null ? "is" : "=", org);
  }
  private async claim(work: Work) {
    if (!this.config.get().retention.destructiveEnabled) return false;
    return this.row(work.id, work.org_id)
      .select("id")
      .where("generation", "=", work.generation)
      .where("state", "!=", "done")
      .forUpdate()
      .skipLocked()
      .executeTakeFirst();
  }
  private root({ orgId, conversationId }: { orgId: string; conversationId: string }) {
    return this.db
      .selectFrom("conversations")
      .where("org_id", "=", orgId)
      .where("id", "=", conversationId)
      .where("parent_conversation_id", "is", null);
  }
  private async advance(
    work: Work,
    state: Work["state"],
    delay = 0,
    cursors?: Pick<Work, "cursor_id" | "usage_cursor">,
    reason: string | null = null,
  ) {
    const due = new Date(Date.now() + delay);
    const row = await this.db
      .updateTable("retention_work")
      .set({
        generation: work.generation + 1,
        state,
        due_at: due,
        blocked_reason: reason,
        ...cursors,
      })
      .where("id", "=", work.id)
      .where("org_id", work.org_id === null ? "is" : "=", work.org_id)
      .returning(["id", "org_id", "generation"])
      .executeTakeFirstOrThrow();
    if (state !== "done") await enqueueRetention(this.outbox, row, due);
  }

  @Transactional()
  private async purge(
    work: Work,
    target: { orgId: string; conversationId: string },
    prepared: Preparation | undefined,
  ) {
    if (!(await this.claim(work))) return;
    const root = await lockPurgeRoot(this.db.db, this.ceilings, target);
    if (!root) return this.advance(work, "done");
    if (!root.deleted_at)
      return this.advance(work, "blocked", REVISIT, undefined, "live_conversation");
    const hold = root.deleted_at.getTime() + 30 * DAY - root.now.getTime();
    if (hold > 0) return this.advance(work, "blocked", hold, undefined, "recovery_hold");
    // Any still-owed device notice belongs to its delivery sweep. A stopped or unreachable
    // device can still owe an acknowledgement after the service restore window has elapsed.
    const blockers = await sql<{ blocked: boolean }>`
      WITH RECURSIVE tree(id,deleted_at) AS (
        SELECT id,deleted_at FROM capybara.conversations WHERE id=${target.conversationId} AND org_id=${target.orgId}
        UNION
        SELECT c.id,c.deleted_at FROM capybara.conversations c JOIN tree t ON c.parent_conversation_id=t.id
        WHERE c.org_id=${target.orgId}
      ) SELECT EXISTS (SELECT 1 FROM tree t WHERE t.deleted_at>now()-interval '30 days'
        OR EXISTS (SELECT 1 FROM capybara.device_conversation_notices n WHERE n.org_id=${target.orgId} AND n.conversation_id=t.id)
        OR EXISTS (SELECT 1 FROM capybara.runs r WHERE r.conversation_id=t.id AND r.status IN ('queued','running','waiting'))
      ) AS blocked`.execute(this.db.db);
    if (blockers.rows[0]?.blocked || !prepared)
      return this.advance(work, "blocked", REVISIT, undefined, "tree_obligation");
    const result = await purgeConversationBatch(
      this.db.db,
      root,
      prepared,
      this.outbox,
      this.config.get().retention.erasureEnabled,
    );
    await this.advance(
      work,
      result === "more" ? "ready" : result,
      result === "blocked" ? REVISIT : 0,
      undefined,
      result === "blocked" ? "dependent_cleanup" : null,
    );
  }

  private async scan(work: Work, orgId: string) {
    const policy = await readOrgRetention(this.db.db, orgId);
    let candidates = this.db
      .selectFrom("conversations")
      .select("id")
      .where("org_id", "=", orgId)
      .where("deleted_at", "is", null)
      // an external conversation expires as a chat does (local agents spec Part 2)
      .where("kind", "in", ["chat", "external"])
      .where("parent_conversation_id", "is", null);
    if (work.cursor_id) candidates = candidates.where("id", ">", work.cursor_id);
    const ageDays = policy.conversationDays;
    const roots =
      work.cursor_id === END || ageDays === null
        ? []
        : await candidates
            .where("updated_at", "<", cutoff(ageDays))
            .orderBy("id")
            .limit(BATCH)
            .execute();
    if (ageDays !== null) {
      for (const root of roots) {
        if (!this.config.get().retention.destructiveEnabled) return;
        await this.conversations.expireForRetention(orgId, root.id, cutoff(ageDays), async () =>
          Boolean(await this.claim(work)),
        );
      }
    }
    let usage = this.db
      .selectFrom("model_usage")
      .select("id")
      .where("org_id", "=", orgId)
      .where((eb) =>
        eb.or([eb("reported_at", "is not", null), eb("report_failed_at", "is", null)]),
      );
    if (work.usage_cursor) usage = usage.where("id", ">", work.usage_cursor);
    const rows =
      policy.usageDays === null || work.usage_cursor === END
        ? []
        : await usage
            .where("occurred_at", "<", cutoff(policy.usageDays))
            .orderBy("id")
            .limit(BATCH)
            .execute();
    const clear: string[] = [];
    for (const row of rows) {
      if (await this.reports.clear(orgId, [modelUsageJobId(row.id)])) clear.push(row.id);
    }
    await this.scanBatch(work, orgId, clear, {
      cursor_id: roots.length === BATCH ? (roots.at(-1)?.id ?? END) : END,
      usage_cursor: rows.length === BATCH ? (rows.at(-1)?.id ?? END) : END,
    });
  }

  @Transactional()
  private async scanBatch(
    work: Work,
    orgId: string,
    usageIds: string[],
    cursors: Pick<Work, "cursor_id" | "usage_cursor">,
  ) {
    if (!(await this.claim(work))) return;
    const policy = await readOrgRetention(this.db.db, orgId, { lock: true });
    if (usageIds.length && policy.usageDays !== null) {
      const rows = await sql<{ occurred_at: Date }>`
        DELETE FROM capybara.model_usage u USING (
          SELECT id FROM capybara.model_usage WHERE org_id=${orgId} AND id=ANY(${usageIds}::uuid[])
          AND occurred_at<${cutoff(policy.usageDays)} AND (reported_at IS NOT NULL OR report_failed_at IS NULL)
          AND NOT EXISTS (SELECT 1 FROM capybara.usage_report_obligations o WHERE o.org_id=${orgId}
            AND o.job_id=('usage-model-' || model_usage.id::text))
          AND NOT EXISTS (SELECT 1 FROM capybara.outbox b WHERE b.org_id=${orgId}
            AND b.queue=${USAGE_REPORT_QUEUE} AND b.job_id=('usage-model-' || model_usage.id::text))
          ORDER BY id FOR UPDATE SKIP LOCKED
        ) picked WHERE u.org_id=${orgId} AND u.id=picked.id RETURNING u.occurred_at`.execute(
        this.db.db,
      );
      if (rows.rows.length)
        await recordRetentionLoss(this.db.db, orgId, {
          usage: new Date(Math.min(...rows.rows.map((r) => r.occurred_at.getTime()))),
          usageThrough: new Date(Math.max(...rows.rows.map((r) => r.occurred_at.getTime()))),
        });
    }
    const auditCount = await this.auditBatch(orgId, policy.auditDays);
    const hostCount = await this.revokedPrivateHostBatch(orgId);
    const finished =
      cursors.cursor_id === END &&
      cursors.usage_cursor === END &&
      auditCount < BATCH &&
      hostCount < BATCH;
    await this.advance(
      work,
      "ready",
      finished ? REVISIT : 0,
      finished ? { cursor_id: null, usage_cursor: null } : cursors,
    );
  }

  @Transactional()
  private async platformAudit(work: Work) {
    if (!(await this.claim(work))) return;
    const policy = await readPlatformRetention(this.db.db, true);
    const count = await this.auditBatch(null, policy.platformAuditDays);
    await this.advance(work, "ready", count === BATCH ? 0 : REVISIT);
  }

  /**
   * Revoked remembered private hosts of the org, {@link REVOKED_PRIVATE_HOST_DAYS} after their
   * revoke and only once the device acknowledged the kill the revoke owed (`kill_acked_at`,
   * `PrivateHostKills`): a row still owing its kill stays, so the sweep can owe it again. Whatever
   * the org's retention policy: the revoke and grant stay in the audit log.
   */
  private async revokedPrivateHostBatch(orgId: string) {
    const picked = this.db
      .selectFrom("device_private_hosts")
      .select("id")
      .where("org_id", "=", orgId)
      .where("revoked_at", "<", cutoff(REVOKED_PRIVATE_HOST_DAYS))
      .where("kill_acked_at", "is not", null)
      .orderBy("id")
      .limit(BATCH)
      .forUpdate()
      .skipLocked();
    const result = await this.db
      .deleteFrom("device_private_hosts")
      .where("org_id", "=", orgId)
      .where("id", "in", picked)
      .executeTakeFirst();
    return Number(result.numDeletedRows);
  }

  private async auditBatch(orgId: string | null, days: number | null) {
    if (days === null) return 0;
    const picked = this.db
      .selectFrom("audit_events")
      .select("id")
      .where("org_id", orgId === null ? "is" : "=", orgId)
      .where("at", "<", cutoff(days))
      .orderBy("id")
      .limit(BATCH)
      .forUpdate()
      .skipLocked();
    const result = await this.db
      .deleteFrom("audit_events")
      .where("org_id", orgId === null ? "is" : "=", orgId)
      .where("id", "in", picked)
      .executeTakeFirst();
    return Number(result.numDeletedRows);
  }
}

@Module({
  imports: [ConversationsModule, RetentionReportObligationsModule, PermissionCeilingWritesModule],
  providers: [RetentionWorker],
  exports: [RetentionWorker],
})
export class RetentionWorkerModule {}
