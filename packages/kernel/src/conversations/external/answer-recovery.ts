import { Inject, Injectable } from "@nestjs/common";
import { sql } from "kysely";
import { KernelDb } from "../../infra/database/kernel-db.js";
import { asPlatform, withOrgScope } from "../../infra/database/org-scope.js";
import { TransactionHost } from "../../infra/database/transaction-host.js";
import { Transactional } from "../../infra/database/transactional.decorator.js";
import {
  SERVICE_REQUEST_MAX_MS,
  SERVICE_REQUEST_OVERHEAD_MS,
} from "../../sandbox/service-request-budget.js";
import { EventLog } from "../event-log.js";
import { answerNotice } from "./answer-notice.js";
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
};

@Injectable()
export class AnswerRecovery {
  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(EventLog) private readonly events: EventLog,
  ) {}

  async sweep(signal?: AbortSignal) {
    // org-filter: deployment-wide scan of explicitly pending answer receipts, settled in their own org.
    const claims = await asPlatform("find stalled local answer receipts", () =>
      sql<Claim>`
     SELECT d.org_id,d.conversation_id,d.request_id,d.id,d.decision->>'dispatchId' AS dispatch_id
     FROM capybara.device_host_decisions d
     WHERE ${stale} AND d.request_id IS NOT NULL AND d.decision->>'dispatchId' IS NOT NULL
       AND EXISTS(SELECT 1 FROM capybara.conversations c WHERE c.org_id=d.org_id AND c.id=d.conversation_id
         AND c.external->>'extension'='local-agents')
     ORDER BY dispatched_at,id LIMIT ${STALL_BATCH}`.execute(this.db.db),
    );
    for (const claim of claims.rows) {
      signal?.throwIfAborted();
      await withOrgScope(claim.org_id, () => this.settle(claim));
    }
  }

  @Transactional()
  private async settle(claim: Claim) {
    const { org_id: orgId, conversation_id: conversationId, id } = claim;
    // Mirror, stop and finish all lock the conversation before the request.
    const live = await this.db
      .selectFrom("conversations")
      .select("id")
      .where("org_id", "=", orgId)
      .where("id", "=", conversationId)
      .where(sql<string>`external->>'extension'`, "=", "local-agents")
      .forNoKeyUpdate()
      .executeTakeFirst();
    if (!live) return;
    const changed = await this.db
      .updateTable("device_host_decisions")
      .set({ decision: sql`decision || '{"receipt":"uncertain"}'::jsonb` })
      .where("org_id", "=", orgId)
      .where("id", "=", id)
      .where(stale)
      .where(sql<string>`decision->>'dispatchId'`, "=", claim.dispatch_id)
      .returning("id")
      .executeTakeFirst();
    if (changed)
      await answerNotice(this.events, conversationId, claim.request_id, id, "answer_uncertain");
  }

  // A worker clock ahead of Postgres may receive the timer early. Keep that
  // same job delayed even when an overlapping socket wake holds the claim.
  async delay(d: ExternalCallJobData) {
    if (!d.decisionId || !d.answerAttempt) return;
    const timer = await this.db
      .selectFrom("device_host_decisions")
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
    if (timer && timer.left > 0)
      return { delayUntil: Date.now() + Math.max(100, Math.ceil(timer.left)) };
  }
}
