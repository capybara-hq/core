import type { ModelUsage } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import { sql } from "kysely";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { UsageReportJobs } from "../runtime/usage-report-jobs.js";
import { EventLog } from "./event-log.js";
import type { ConversationEvent } from "./events.js";
import { type LocalTitleClaim, recheckLocalTitleClaim } from "./external/service/title-claim.js";

@Injectable()
export class LocalTitleWriter {
  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(EventLog) private readonly eventLog: EventLog,
    @Inject(UsageReportJobs) private readonly usageJobs: UsageReportJobs,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
  ) {}

  @Transactional({ propagation: "requires_new" })
  async writeLocalTitle(
    claim: LocalTitleClaim,
    out: { provider: string; model: string; usage: ModelUsage },
    title: string | null,
  ): Promise<{ written: boolean; usage: ConversationEvent | undefined }> {
    const { orgId, accountId, conversationId, turnId } = claim;
    const candidate = structuredClone(claim.candidate);
    const skipped = { written: false, usage: undefined };
    if (
      candidate.rollout !== "first_exchange" ||
      candidate.accountId !== accountId ||
      candidate.turnId !== turnId ||
      !candidate.binding ||
      !candidate.completion
    )
      return skipped;

    // Take the event log's conversation lock first. A rename or archive can clear
    // the candidate, but the first message still identifies the billed exchange.
    const owner = await this.db
      .selectFrom("conversations")
      .select("id")
      .where("org_id", "=", orgId)
      .where("account_id", "=", accountId)
      .where("id", "=", conversationId)
      .where("kind", "=", "external")
      .where("agent_id", "is", null)
      .where("title_attempts", "=", 1)
      .where(sql<boolean>`external->>'extension'='local-agents'`)
      .where((eb) =>
        eb.exists(
          eb
            .selectFrom("conversation_events")
            .select("seq")
            .where("org_id", "=", orgId)
            .where("conversation_id", "=", conversationId)
            .where("seq", "=", "1")
            .where("type", "=", "external_user_message")
            .where(sql<boolean>`payload->>'messageId'=${turnId}
          AND payload->'localAuthority'->>'modeId'=${candidate.modeId}`),
        ),
      )
      .forUpdate()
      .executeTakeFirst();
    if (!owner) return skipped;

    const u = out.usage;
    const { events, fresh } = await this.eventLog.appendInReport(conversationId, [
      {
        type: "usage",
        idemKey: "usage_title:0",
        payload: {
          step: 0,
          purpose: "title",
          provider: out.provider,
          model: out.model,
          inputTokens: u.inputTokens,
          outputTokens: u.outputTokens,
          cacheReadTokens: u.cacheReadTokens,
          cacheWriteTokens: u.cacheWriteTokens,
          ...(u.outputImages !== undefined && { outputImages: u.outputImages }),
          ...(u.cacheWriteByTtl && {
            cacheWriteByTtl: u.cacheWriteByTtl.map(({ ttl, tokens }) => ({ ttl, tokens })),
          }),
        },
      },
    ]);
    // The single attempt's usage row fences both reporting and result replay.
    if (!fresh[0]) return skipped;
    await this.usageJobs.oweEvents(conversationId, events);
    const usage = events[0];
    const pinned = { orgId, accountId, conversationId, turnId, candidate };
    if (title === null || !(await recheckLocalTitleClaim(this.db, pinned)))
      return { written: false, usage };
    const row = await this.db
      .updateTable("conversations")
      .set({ title, title_source: "generated", local_title_candidate: null })
      .where("org_id", "=", orgId)
      .where("account_id", "=", accountId)
      .where("id", "=", conversationId)
      .returning("id")
      .executeTakeFirst();
    return { written: !!row, usage };
  }
}
