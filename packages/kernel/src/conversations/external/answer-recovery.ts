import { Inject, Injectable } from "@nestjs/common";
import { sql } from "kysely";
import { KernelDb } from "../../infra/database/kernel-db.js";
import { asPlatform, withOrgScope } from "../../infra/database/org-scope.js";
import { TransactionHost } from "../../infra/database/transaction-host.js";
import { Transactional } from "../../infra/database/transactional.decorator.js";
import { KERNEL_LOGGER } from "../../infra/tokens.js";
import type { KernelLogger } from "../../log.js";
import {
  SERVICE_REQUEST_MAX_MS,
  SERVICE_REQUEST_OVERHEAD_MS,
} from "../../sandbox/service-request-budget.js";
import { EventLog } from "../event-log.js";
import { receiptNotice } from "./answer-notice.js";
import type { ExternalCallJobData } from "./external-calls.js";
import { STALL_BATCH } from "./service/shared.js";

// The person request is aborted after at most 600 + 30 seconds. Even
// the longer isolated transport budget (600 + 90) has 210 seconds to settle.
const stale = sql<boolean>`kind='request' AND decision->>'receipt'='pending'
  AND dispatched_at < clock_timestamp() - ${SERVICE_REQUEST_MAX_MS + SERVICE_REQUEST_OVERHEAD_MS + 210_000} * interval '1 millisecond'`;

type Claim = {
  org_id: string;
  conversation_id: string;
  request_id: string;
  id: string;
  dispatch_id: string;
  stamp: string;
};

@Injectable()
export class AnswerRecovery {
  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(KERNEL_LOGGER) private readonly log: KernelLogger,
    @Inject(EventLog) private readonly events: EventLog,
  ) {}

  // A failed scan must not prevent the independent message recovery.
  async sweepSafely(signal?: AbortSignal) {
    signal?.throwIfAborted();
    try {
      await this.sweep(signal);
    } catch (error) {
      signal?.throwIfAborted();
      this.log.warn("local answer sweep failed", { error });
    }
    signal?.throwIfAborted();
  }

  async sweep(signal?: AbortSignal, limit = STALL_BATCH) {
    // Failures do not spend the batch. Page past them using Postgres precision,
    // so even a whole page of broken claims cannot hide the next conversation.
    let after: Claim | undefined;
    let remaining = limit;
    while (remaining > 0) {
      signal?.throwIfAborted();
      const requested = remaining;
      const { rows } = await this.page(after, requested);
      for (const claim of rows) {
        signal?.throwIfAborted();
        try {
          await withOrgScope(claim.org_id, () => this.settle(claim));
          remaining--;
        } catch (error) {
          signal?.throwIfAborted();
          this.log.warn("local answer recovery failed", {
            orgId: claim.org_id,
            conversationId: claim.conversation_id,
            decisionId: claim.id,
            error,
          });
        }
      }
      if (rows.length < requested) return;
      after = rows.at(-1);
    }
  }

  private page(after: Claim | undefined, limit: number) {
    const cursor = after
      ? sql`AND (d.dispatched_at,d.id) > (${after.stamp}::timestamptz,${after.id})`
      : sql``;
    // org-filter: deployment-wide scan of explicitly pending answer receipts, settled in their own org.
    return asPlatform("find stalled local answer receipts", () =>
      sql<Claim>`
     SELECT d.org_id,d.conversation_id,d.request_id,d.id,d.dispatched_at::text AS stamp,d.decision->>'dispatchId' AS dispatch_id
     FROM capybara.device_host_decisions d
     WHERE ${stale} AND d.request_id IS NOT NULL AND d.decision->>'dispatchId' IS NOT NULL
       AND EXISTS(SELECT 1 FROM capybara.conversations c WHERE c.org_id=d.org_id AND c.id=d.conversation_id
         AND c.external->>'extension'='local-agents')
       ${cursor}
     ORDER BY dispatched_at,id LIMIT ${limit}`.execute(this.db.db),
    );
  }

  @Transactional()
  private async settle(claim: Claim) {
    const { org_id: orgId, conversation_id: conversationId, id } = claim;
    // Mirror, stop and finish all lock the conversation before the request.
    const live = await this.db
      .selectFrom("conversations")
      .select("deleted_at")
      .where("org_id", "=", orgId)
      .where("id", "=", conversationId)
      .where(sql<string>`external->>'extension'`, "=", "local-agents")
      .forUpdate()
      .executeTakeFirst();
    if (!live) return;
    const changed = await this.db
      .updateTable("device_host_decisions")
      .set({ decision: sql`decision || '{"receipt":"uncertain"}'::jsonb` })
      .where("org_id", "=", orgId)
      .where("id", "=", id)
      .where(stale)
      .where(sql<string>`decision->>'dispatchId'`, "=", claim.dispatch_id)
      .returning(["decision", "closed_at"])
      .executeTakeFirst();
    if (changed && !live.deleted_at)
      await receiptNotice(this.events, conversationId, claim.request_id, id, changed, "uncertain");
  }

  // A worker clock ahead of Postgres may receive the timer early. Keep that
  // same job delayed even when an overlapping socket wake holds the claim.
  async delay(d: ExternalCallJobData) {
    if (!d.decisionId || !d.answerAttempt) return;
    const timer = await this.db
      .selectFrom("device_host_decisions")
      .select(
        sql<boolean>`dispatched_at IS NOT NULL AND decision->>'receipt'='pending'`.as("inFlight"),
      )
      .select(
        sql<number>`(decision->>'retryAt')::float8-extract(epoch from clock_timestamp())*1000`.as(
          "left",
        ),
      )
      .where("org_id", "=", d.orgId)
      .where("id", "=", d.decisionId)
      .where("kind", "=", "request")
      .where("closed_at", "is", null)
      .where(sql<string>`decision->>'retry'`, "=", String(d.answerAttempt))
      .where(sql<string>`decision->>'optionId'`, "=", d.optionId ?? "")
      .executeTakeFirst();
    // The release transaction can still see a future retryAt while this
    // worker sees an already due timer and the pre-commit pending claim.
    // Keep this job until it can observe the release or terminal receipt.
    if (timer?.inFlight) return { delayUntil: Date.now() + 1000 };
    if (timer && timer.left > 0)
      return { delayUntil: Date.now() + Math.max(100, Math.ceil(timer.left)) };
  }
}
