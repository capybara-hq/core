import { sql } from "kysely";
import type { LocalTitleCandidate } from "../../../db/kernel-schema.js";
import type { KernelDb } from "../../../infra/database/kernel-db.js";
import type { TransactionHost } from "../../../infra/database/transaction-host.js";
import type { EventLog } from "../../event-log.js";
import { selectLocalTitleInput } from "../title-input.js";
import { hasSettledTitleAuthority } from "./title-postclaim.js";

export interface LocalTitleKey {
  orgId: string;
  accountId: string;
  conversationId: string;
  turnId: string;
}

interface ClaimDeps {
  db: KernelDb;
  eventLog: Pick<EventLog, "readAfter">;
  txHost: Pick<TransactionHost, "run">;
}

export interface LocalTitleClaim extends LocalTitleKey {
  candidate: Required<LocalTitleCandidate>;
  prompt: string;
  reply: string;
}

function eligible(
  key: LocalTitleKey,
  candidate: LocalTitleCandidate | null,
): candidate is Required<LocalTitleCandidate> {
  return (
    candidate?.rollout === "first_exchange" &&
    candidate.accountId === key.accountId &&
    candidate.turnId === key.turnId &&
    !!candidate.binding &&
    !!candidate.completion
  );
}

/**
 * Take the conversation lock in event-log order. Never hand the worker the ephemeral
 * excerpts until the attempt has committed. A delivery retry cannot release them again.
 */
export async function claimLocalTitle(
  { db, eventLog, txHost }: ClaimDeps,
  key: LocalTitleKey,
): Promise<LocalTitleClaim | null> {
  const { orgId, accountId, conversationId, turnId } = key;
  const pinned = { orgId, accountId, conversationId, turnId };
  return txHost.run(
    async () => {
      const row = await db
        .selectFrom("conversations")
        .where("org_id", "=", orgId)
        .where("id", "=", conversationId)
        .where("account_id", "=", accountId)
        .where("kind", "=", "external")
        .where("agent_id", "is", null)
        .where(sql<boolean>`external->>'extension'='local-agents'`)
        .select("local_title_candidate")
        .where("title_attempts", "=", 0)
        .forUpdate()
        .executeTakeFirst();
      const candidate = row?.local_title_candidate ?? null;
      if (!eligible(pinned, candidate)) return null;
      // This also bounds the prefix length before the log read.
      if (!(await hasSettledTitleAuthority(db, orgId, conversationId, candidate, 0))) return null;
      const { terminalSeq, messageIds } = candidate.completion;
      const events = await eventLog.readAfter(conversationId, 0, terminalSeq);
      const first = events[0];
      if (
        events.length !== terminalSeq ||
        first?.conversationId !== conversationId ||
        first.type !== "external_user_message" ||
        !first.payload.localAuthority ||
        !("modeId" in first.payload.localAuthority) ||
        first.payload.localAuthority.modeId !== candidate.modeId
      )
        return null;
      const excerpt = selectLocalTitleInput(events, {
        treeId: candidate.binding.treeId,
        turnId,
        messageIds,
      });
      if (!excerpt) return null;
      const claimed = await db
        .updateTable("conversations")
        .set({ title_attempts: 1 })
        .where("org_id", "=", orgId)
        .where("id", "=", conversationId)
        .where("account_id", "=", accountId)
        .where("title_attempts", "=", 0)
        .returning("id")
        .executeTakeFirst();
      return claimed ? { ...pinned, candidate, ...excerpt } : null;
    },
    { propagation: "requires_new" },
  );
}

/**
 * Check immediately before policy and dispatch, after the worker's separate
 * ConversationAccess.isAccessible check. Check again under the conversation lock
 * before publishing the result. A lost claim never cancels accounting for a sent call.
 */
export async function recheckLocalTitleClaim(
  db: KernelDb,
  claim: LocalTitleKey & Pick<LocalTitleClaim, "candidate">,
): Promise<boolean> {
  if (!eligible(claim, claim.candidate)) return false;
  return hasSettledTitleAuthority(db, claim.orgId, claim.conversationId, claim.candidate, 1);
}
