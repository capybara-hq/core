import { sql } from "kysely";
import type { LocalTitleCandidate } from "../../../db/kernel-schema.js";
import type { KernelDb } from "../../../infra/database/kernel-db.js";
import { currentCeiling } from "../external-actions.js";
import { currentObservationBinding } from "../local-observation-bindings.js";
import { launchContext } from "../local-processes.js";

/** Called with the locked conversation's candidate before terminal cleanup closes the message.
 * Read both receipts and the live grants together. A terminal that beats delivery confirmation
 * cannot be qualified later by a replay or a replacement tree. */
export async function hasTitleAuthority(
  db: KernelDb,
  orgId: string,
  conversationId: string,
  candidate: LocalTitleCandidate,
): Promise<boolean> {
  const { binding, accountId, deviceId, modeId, turnId } = candidate;
  if (!binding) return false;
  const { decisionId, bindingId, placementId, treeId } = binding;
  const { rows } = await sql<{ epoch: string; consent: unknown; consent_revision: number }>`
    SELECT authority.epoch, authority.consent, authority.consent_revision
    FROM capybara.device_local_launches l
    JOIN capybara.device_work_bindings b ON b.org_id=l.org_id AND b.id=l.binding_id
    JOIN capybara.device_host_decisions msg ON msg.org_id=l.org_id
      AND msg.account_id=l.account_id AND msg.device_id=l.device_id
      AND msg.conversation_id=l.conversation_id AND msg.placement_id=l.placement_id
      AND msg.tree_id=l.tree_id
    ${launchContext}
    WHERE l.org_id=${orgId} AND l.conversation_id=${conversationId}
      AND l.account_id=${accountId} AND l.device_id=${deviceId}
      AND l.mode_id=${modeId} AND l.mode_revision=1
      AND l.binding_id=${bindingId} AND l.placement_id=${placementId} AND l.tree_id=${treeId}
      AND msg.id=${decisionId} AND msg.kind='message' AND msg.turn_id=${turnId}
      AND msg.dispatched_at IS NOT NULL AND msg.closed_at IS NULL
      AND msg.decision='{"outcome":"accepted","launch":true}'::jsonb
      AND msg.scope=jsonb_build_object('initiator','person','agent',b.required_scope->'agent',
        'mode',b.required_scope->'mode','root',b.required_scope->'root')
      AND c.external_delivered_seq=1 AND ${currentObservationBinding}
  `.execute(db.db);
  const [row] = rows;
  return rows.length === 1 && !!row && row.epoch !== null && currentCeiling(row);
}
