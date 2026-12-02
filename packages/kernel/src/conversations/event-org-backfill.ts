import { createHash } from "node:crypto";
import { Inject, Injectable } from "@nestjs/common";
import { sql } from "kysely";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { asPlatform } from "../infra/database/org-scope.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { LockService } from "../infra/lock/lock.service.js";
import { OutboxService } from "../infra/outbox/outbox.service.js";
import { LockedInterval } from "../infra/schedule/locked-interval.js";
import { KERNEL_LOGGER } from "../infra/tokens.js";
import type { KernelLogger } from "../log.js";
import { MAINTENANCE_QUEUE_NAME } from "../runtime/maintenance-queue.js";

/** The maintenance job name for one batched backfill step (no `:`). */
export const EVENT_ORG_BACKFILL_JOB = "conversation-events-org-backfill";

/** The periodic kickoff's name (scheduler key and lock; no `:`). */
export const EVENT_ORG_BACKFILL_KICKOFF_JOB = "conversation-events-org-backfill-kickoff";

/** How often the worker kickoff checks for remaining NULL `org_id` rows during rolling deploys. */
export const EVENT_ORG_BACKFILL_KICKOFF_PERIOD_MS = 15 * 60_000;

/** Rows committed per short backfill transaction. */
export const EVENT_ORG_BACKFILL_BATCH = 5_000;

/** Keyset cursor in primary-key `(conversation_id, seq)` order. */
export interface EventOrgBackfillCursor {
  conversationId: string;
  /** `bigint` serialized as decimal string to stay lossless in JSON job payloads. */
  seq: string;
}

/** Payload of one {@link EVENT_ORG_BACKFILL_JOB} batch. */
export interface EventOrgBackfillData {
  /** Exclusive keyset cursor; `null` starts from the beginning of `(conversation_id, seq)`. */
  after: EventOrgBackfillCursor | null;
  /** Optional batch size override (clamped to `1..EVENT_ORG_BACKFILL_BATCH`); tests use small values. */
  batchSize?: number;
}

/** Counts produced by the post-backfill parent and ownership integrity check. */
export interface EventOrgIntegrity {
  /** Events whose `conversation_id` has no matching row in `conversations`. */
  missingParents: number;
  /** Events whose non-null `org_id` disagrees with their parent conversation's `org_id`. */
  mismatchedOrgs: number;
  /** Events whose `org_id` is still `NULL`. */
  remainingNulls: number;
}

/** Outcome of one committed backfill batch. */
export interface EventOrgBackfillBatchResult {
  /** Rows whose `org_id` was filled in this transaction. */
  updated: number;
  /** Last `(conversation_id, seq)` key locked in this batch, or `null` if none matched. */
  last: EventOrgBackfillCursor | null;
  /** Cursor of the next batch owed via the outbox, or `null` when this pass reached the end. */
  next: EventOrgBackfillCursor | null;
  /** True when the pass reached the end and verified zero remaining `NULL` rows. */
  done: boolean;
  /** Populated when the pass finished with no remaining `NULL` rows. */
  integrity?: EventOrgIntegrity;
}

/**
 * Deterministic BullMQ / outbox job id for a backfill batch cursor (no `:`).
 * The first batch uses a fixed id so repeated kickoffs deduplicate cleanly; subsequent batches
 * hash the `(conversationId, seq)` key so arbitrary conversation ids never introduce `:`.
 */
export function eventOrgBackfillJobId(after: EventOrgBackfillCursor | null): string {
  if (after === null) return `${EVENT_ORG_BACKFILL_JOB}-first`;
  const digest = createHash("sha256")
    .update(`${after.conversationId}\0${after.seq}`)
    .digest("hex")
    .slice(0, 16);
  return `${EVENT_ORG_BACKFILL_JOB}-${digest}`;
}

/**
 * Worker-only batched backfill of `conversation_events.org_id` from `conversations` (issue #1175):
 *
 * - Migration 0215 adds the nullable `org_id` column and `NOT VALID` composite FK with short locks
 *   only; this job fills existing and rolling-window NULL rows outside migration transactions.
 * - Each invocation commits one short `@Transactional()` batch of up to
 *   {@link EVENT_ORG_BACKFILL_BATCH} (5,000) rows ordered by `(conversation_id, seq)` using
 *   `FOR UPDATE OF e SKIP LOCKED`, so concurrent appends and two concurrent workers never block or
 *   deadlock on each other.
 * - When a full batch is processed, the next resumable cursor job is owed atomically in the same
 *   transaction through `OutboxService.add` under a deterministic job id without `:`.
 * - When no `NULL` rows remain, the job verifies that zero events lack a parent conversation and
 *   zero events carry a mismatched `org_id`, then stops.
 */
@Injectable()
export class EventOrgBackfillJob {
  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(OutboxService) private readonly outbox: Pick<OutboxService, "add">,
    @Inject(KERNEL_LOGGER) private readonly log: Pick<KernelLogger, "info" | "warn">,
  ) {}

  /** Whether any `conversation_events` row still has `org_id IS NULL`. */
  anyNullOrg(): Promise<boolean> {
    // org-filter: deployment-wide existence check for unbackfilled conversation_events rows
    return asPlatform(
      "conversation_events org_id backfill: check for remaining NULL rows",
      async () => {
        const row = await this.db
          .selectFrom("conversation_events")
          .select("conversation_id")
          .where("org_id", "is", null)
          .limit(1)
          .executeTakeFirst();
        return row !== undefined;
      },
    );
  }

  /**
   * Deployment-wide ownership check: counts orphan events (no parent in `conversations`),
   * mismatched non-null `org_id` rows, and remaining `NULL` rows.
   */
  verifyIntegrity(): Promise<EventOrgIntegrity> {
    // org-filter: deployment-wide integrity check across all conversation_events and conversations
    return asPlatform(
      "conversation_events org_id backfill: verify parent and org ownership integrity",
      async () => {
        const res = await sql<{
          missing_parents: number;
          mismatched_orgs: number;
          remaining_nulls: number;
        }>`
          SELECT
            count(*) FILTER (WHERE c.id IS NULL)::int AS missing_parents,
            count(*) FILTER (
              WHERE c.id IS NOT NULL AND e.org_id IS NOT NULL AND e.org_id <> c.org_id
            )::int AS mismatched_orgs,
            count(*) FILTER (WHERE e.org_id IS NULL)::int AS remaining_nulls
          FROM capybara.conversation_events e
          LEFT JOIN capybara.conversations c ON c.id = e.conversation_id
        `.execute(this.db.db);
        const row = res.rows[0];
        return {
          missingParents: row?.missing_parents ?? 0,
          mismatchedOrgs: row?.mismatched_orgs ?? 0,
          remainingNulls: row?.remaining_nulls ?? 0,
        };
      },
    );
  }

  /** Owes the first backfill batch via the transactional outbox (deduplicated by fixed job id). */
  @Transactional()
  async oweFirst(opts: { batchSize?: number } = {}): Promise<boolean> {
    const data: EventOrgBackfillData =
      opts.batchSize === undefined ? { after: null } : { after: null, batchSize: opts.batchSize };
    return this.outbox.add({
      queue: MAINTENANCE_QUEUE_NAME,
      name: EVENT_ORG_BACKFILL_JOB,
      jobId: eventOrgBackfillJobId(null),
      data,
    });
  }

  /**
   * Executes one committed batch starting strictly after `data.after`, owes the next batch if the
   * batch was full, and verifies integrity once no `NULL` rows remain.
   */
  async runBatch(
    data: EventOrgBackfillData = { after: null },
  ): Promise<EventOrgBackfillBatchResult> {
    const rawSize = data.batchSize ?? EVENT_ORG_BACKFILL_BATCH;
    const batchSize = Math.max(1, Math.min(EVENT_ORG_BACKFILL_BATCH, Math.floor(rawSize)));
    // org-filter: deployment-wide batched backfill of conversation_events.org_id from conversations
    const batch = await asPlatform("conversation_events org_id backfill batch", () =>
      this.commitBatch(data.after ?? null, batchSize, data.batchSize),
    );
    if (batch.next !== null) {
      return { ...batch, done: false };
    }
    if (await this.anyNullOrg()) {
      // Either a concurrent worker still holds uncommitted NULL rows or an old replica inserted a
      // NULL row behind our cursor; the next kickoff or sibling worker finishes it.
      return { ...batch, done: false };
    }
    const integrity = await this.verifyIntegrity();
    if (integrity.missingParents > 0 || integrity.mismatchedOrgs > 0) {
      throw new Error(
        `conversation_events org_id integrity check failed: missingParents=${integrity.missingParents}, mismatchedOrgs=${integrity.mismatchedOrgs}`,
      );
    }
    if (batch.updated > 0) {
      this.log.info("conversation_events org_id backfill pass finished", { ...integrity });
    }
    return {
      ...batch,
      done: integrity.remainingNulls === 0,
      integrity,
    };
  }

  @Transactional()
  private async commitBatch(
    after: EventOrgBackfillCursor | null,
    batchSize: number,
    explicitBatchSize: number | undefined,
  ): Promise<Pick<EventOrgBackfillBatchResult, "updated" | "last" | "next">> {
    // Split the cursor branch so Postgres uses a pure index range scan on conversation_events_pkey
    // when resuming after a cursor instead of falling back to an OR scan from the start.
    const cursorClause =
      after === null
        ? sql``
        : sql`AND (e.conversation_id, e.seq) > (${after.conversationId}, ${after.seq}::bigint)`;
    const res = await sql<{
      fetched_count: number;
      missing_parents: number;
      updated_count: number;
      last_conv: string | null;
      last_seq: string | null;
    }>`
      WITH batch AS (
        SELECT e.conversation_id, e.seq, c.id AS parent_id, c.org_id
        FROM capybara.conversation_events e
        LEFT JOIN capybara.conversations c ON c.id = e.conversation_id
        WHERE e.org_id IS NULL
          ${cursorClause}
        ORDER BY e.conversation_id, e.seq
        LIMIT ${batchSize}
        FOR UPDATE OF e SKIP LOCKED
      ),
      updated AS (
        UPDATE capybara.conversation_events e
        SET org_id = batch.org_id
        FROM batch
        WHERE batch.parent_id IS NOT NULL
          AND e.conversation_id = batch.conversation_id
          AND e.seq = batch.seq
          AND e.org_id IS NULL
        RETURNING e.conversation_id, e.seq
      )
      SELECT
        (SELECT count(*)::int FROM batch) AS fetched_count,
        (SELECT count(*)::int FROM batch WHERE parent_id IS NULL) AS missing_parents,
        (SELECT count(*)::int FROM updated) AS updated_count,
        (SELECT conversation_id FROM batch ORDER BY conversation_id DESC, seq DESC LIMIT 1) AS last_conv,
        (SELECT seq::text FROM batch ORDER BY conversation_id DESC, seq DESC LIMIT 1) AS last_seq
    `.execute(this.db.db);

    const row = res.rows[0];
    const fetched = row?.fetched_count ?? 0;
    const missingParents = row?.missing_parents ?? 0;
    if (missingParents > 0) {
      throw new Error(
        `conversation_events org_id backfill found ${missingParents} event(s) without a parent conversation`,
      );
    }
    const updated = row?.updated_count ?? 0;
    const last: EventOrgBackfillCursor | null =
      row?.last_conv !== null &&
      row?.last_conv !== undefined &&
      row?.last_seq !== null &&
      row?.last_seq !== undefined
        ? { conversationId: row.last_conv, seq: row.last_seq }
        : null;
    const next = fetched >= batchSize && last !== null ? last : null;
    if (next !== null) {
      const nextData: EventOrgBackfillData =
        explicitBatchSize === undefined
          ? { after: next }
          : { after: next, batchSize: explicitBatchSize };
      await this.outbox.add({
        queue: MAINTENANCE_QUEUE_NAME,
        name: EVENT_ORG_BACKFILL_JOB,
        jobId: eventOrgBackfillJobId(next),
        data: nextData,
      });
    }
    return { updated, last, next };
  }
}

/**
 * Periodic worker-only kickoff for {@link EventOrgBackfillJob} (`@LockedInterval`, once per tick
 * across replicas and once on worker start; provided only under `WorkerModule`). While any
 * `conversation_events` row has `org_id IS NULL`, it owes the first batch under its deterministic
 * job id; once zero `NULL` rows remain, it is a no-op.
 */
@Injectable()
export class EventOrgBackfillKickoffJob {
  constructor(
    @Inject(EventOrgBackfillJob)
    private readonly backfill: Pick<EventOrgBackfillJob, "anyNullOrg" | "oweFirst">,
    @Inject(KernelConfigService) readonly config: KernelConfigService,
    @Inject(LockService) readonly lockService: LockService,
    @Inject(KERNEL_LOGGER) readonly log: KernelLogger,
  ) {}

  @LockedInterval(EVENT_ORG_BACKFILL_KICKOFF_JOB, () => EVENT_ORG_BACKFILL_KICKOFF_PERIOD_MS, {
    runOnStart: true,
  })
  async tick(): Promise<void> {
    if (await this.runOnce()) this.log.info("conversation_events org_id backfill owed");
  }

  /** One kickoff check without the tick lock (the interval body; tests call it directly). */
  async runOnce(opts?: { batchSize?: number }): Promise<boolean> {
    if (!(await this.backfill.anyNullOrg())) return false;
    return this.backfill.oweFirst(opts);
  }
}
