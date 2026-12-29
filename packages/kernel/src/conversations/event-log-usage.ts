import type { ConversationKind } from "../db/kernel-schema.js";
import type { KernelDb } from "../infra/database/kernel-db.js";
import { recordSettledModelUsage, settledUsageBucket } from "../models/budget-counters.js";
import { currentExecutionClaim } from "../runtime/run-execution.js";
import { runPrincipalAccount } from "../runtime/run-principal.js";
import type { ConversationEvent } from "./events.js";

export type FreshUsageEntry = {
  event: Extract<ConversationEvent, { type: "usage" }>;
  sourceRunId: string | undefined;
};

type UsageActorCache = Map<string, { accountId: string | null } | undefined>;

async function resolveUsageAccount(
  t: KernelDb,
  conv: { org_id: string; account_id: string | null; kind: ConversationKind },
  conversationId: string,
  entry: FreshUsageEntry,
  claim: ReturnType<typeof currentExecutionClaim>,
  actors: UsageActorCache,
): Promise<{ found: true; accountId: string | null } | { found: false }> {
  const { event, sourceRunId } = entry;
  if (sourceRunId === undefined) return { found: true, accountId: conv.account_id };
  // Device review can surface its usage on the root log while a child owns the run.
  const owningConversation =
    event.payload.purpose === "review" &&
    claim?.runId === sourceRunId &&
    claim.rootId === conversationId &&
    claim.orgId === conv.org_id
      ? claim.conversationId
      : conversationId;
  const principalKey = `${owningConversation}/${sourceRunId}`;
  if (!actors.has(principalKey)) {
    const run = await t.db
      .selectFrom("runs")
      .select(["id", "trigger_account_id", "budget_run_id", "compact_origin"])
      .where("id", "=", sourceRunId)
      .where("conversation_id", "=", owningConversation)
      .executeTakeFirst();
    actors.set(
      principalKey,
      run && {
        accountId:
          (await runPrincipalAccount(
            t.db,
            run,
            owningConversation === conversationId ? conv.kind : "subagent",
          )) ?? null,
      },
    );
  }
  const actor = actors.get(principalKey);
  return actor ? { found: true, accountId: actor.accountId } : { found: false };
}

/** Settles model usage counters for freshly appended usage events in a stable lock order. */
export async function settleFreshUsage(
  t: KernelDb,
  conv: { org_id: string; account_id: string | null; kind: ConversationKind },
  conversationId: string,
  freshUsage: FreshUsageEntry[],
): Promise<void> {
  if (freshUsage.length === 0) return;
  const actors: UsageActorCache = new Map();
  const settlements = [];
  const claim = currentExecutionClaim();
  for (const entry of freshUsage) {
    const resolved = await resolveUsageAccount(t, conv, conversationId, entry, claim, actors);
    if (!resolved.found) continue;
    settlements.push({
      orgId: conv.org_id,
      accountId: resolved.accountId,
      usageSourceId: conversationId,
      at: entry.event.createdAt,
      usage: entry.event.payload,
      snapshot: entry.event.payload.priceSnapshot ?? null,
    });
  }
  settlements.sort(
    (a, b) =>
      settledUsageBucket(a.snapshot).localeCompare(settledUsageBucket(b.snapshot), "en") ||
      (a.accountId ?? "").localeCompare(b.accountId ?? "", "en"),
  );
  for (const entry of settlements) await recordSettledModelUsage(t.db, entry);
}
