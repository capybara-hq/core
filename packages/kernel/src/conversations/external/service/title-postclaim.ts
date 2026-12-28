import { sql } from "kysely";
import type { LocalTitleCandidate } from "../../../db/kernel-schema.js";
import type { KernelDb } from "../../../infra/database/kernel-db.js";
import { validLocalTitleSuccess } from "../title-input.js";
import { hasTitleReceipt } from "./title-authority.js";
import { MAX_PREFIX_EVENTS } from "./title-settlement.js";

/**
 * Revalidate a sealed exchange in one database snapshot. The worker must also check
 * ConversationAccess.isAccessible outside the transaction (the target may run configured),
 * verify its attempt and select the exact committed prefix before releasing any text.
 * Never hold a row lock across a hook or provider call.
 */
export async function hasSettledTitleAuthority(
  db: KernelDb,
  orgId: string,
  conversationId: string,
  candidate: LocalTitleCandidate,
  expectedAttempts: 0 | 1 = 0,
): Promise<boolean> {
  const { binding, completion, turnId } = candidate;
  if (!binding || !completion) return false;
  const { messageIds, terminalSeq } = completion;
  if (
    !validLocalTitleSuccess({ treeId: binding.treeId, turnId, messageIds }) ||
    !Number.isSafeInteger(terminalSeq) ||
    terminalSeq > MAX_PREFIX_EVENTS ||
    terminalSeq < messageIds.length + 2
  )
    return false;

  // mirrorDecision closes the original accepted message on its terminal. The delivery
  // cursor can advance on this same binding without changing the sealed first exchange.
  return hasTitleReceipt(
    db,
    orgId,
    conversationId,
    candidate,
    sql<boolean>`msg.closed_at IS NOT NULL AND EXISTS (
      SELECT 1 FROM capybara.conversations pinned
      JOIN capybara.accounts owner ON owner.id=pinned.account_id AND owner.status='active'
      JOIN capybara.orgs org ON org.id=pinned.org_id AND org.deleted_at IS NULL
      JOIN capybara.memberships member ON member.org_id=org.id AND member.account_id=owner.id
      WHERE pinned.id=c.id AND pinned.org_id=c.org_id
        AND pinned.agent_id IS NULL AND pinned.title_attempts=${expectedAttempts}
        AND pinned.local_title_candidate=${JSON.stringify(candidate)}::jsonb
        AND pinned.title_source IS DISTINCT FROM 'manual'
        AND pinned.last_seq>=${terminalSeq}
    )`,
  );
}
