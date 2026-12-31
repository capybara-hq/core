import { sql } from "kysely";
import { currentTurn, type LocalOwner } from "../../../device-access/host-decisions.js";
import { ApiError } from "../../../errors.js";
import type { KernelDb } from "../../../infra/database/kernel-db.js";
import { EXTERNAL_CALL_JOBS, EXTERNAL_CALLS_QUEUE } from "../external-calls.js";
import { stoppedTurnFinishedAt } from "./delivery-local.js";
import { requestResolvedKey } from "./shared.js";

// A send enters the log before it has a host decision. Check the whole delivery
// boundary, including inputs still waiting for a worker to claim them.
async function settledInput(db: KernelDb, who: LocalOwner, treeId: string) {
  const { rows } = await sql<{ state: string; message_id: string | null; deliveredSeq: string }>`
    SELECT c.external_state AS state, c.external_delivered_seq::text AS "deliveredSeq", input.payload->>'messageId' AS message_id
    FROM capybara.conversations c
    JOIN capybara.conversation_events input ON input.org_id=c.org_id AND input.conversation_id=c.id
      AND input.type='external_user_message'
      AND (input.payload->>'deliverySeq')::bigint=c.external_delivered_seq
    WHERE c.org_id=${who.orgId} AND c.id=${who.conversationId}
      AND c.account_id=${who.accountId} AND c.device_id=${who.deviceId}
      AND c.external_state IN ('idle','running') AND c.external_delivered_seq>0
      AND NOT EXISTS (
        SELECT 1 FROM capybara.conversation_events queued
        WHERE queued.org_id=c.org_id AND queued.conversation_id=c.id
          AND queued.type='external_user_message'
          AND ((queued.payload->>'deliverySeq')::bigint<=c.external_delivered_seq) IS NOT TRUE
      )
      AND NOT EXISTS (
        SELECT 1 FROM capybara.conversation_events e
        CROSS JOIN LATERAL (
          SELECT ${requestResolvedKey("")} || (e.payload->>'requestId') AS key OFFSET 0
        ) resolution
        WHERE e.org_id=c.org_id AND e.conversation_id=c.id AND e.type='external_request'
          AND e.payload->>'treeId'=${treeId}
          AND (SELECT 1 FROM capybara.conversation_events done
            WHERE done.org_id=c.org_id AND done.conversation_id=c.id
              AND done.idem_key=resolution.key) IS NULL
      )
      AND NOT EXISTS (
        SELECT 1 FROM capybara.local_stop_intents s
        WHERE s.org_id=c.org_id AND s.conversation_id=c.id AND s.click_seq IS NOT NULL
          AND NOT ${stoppedTurnFinishedAt(who.orgId, who.conversationId, sql`s.click_seq`)}
      )
      AND NOT EXISTS (
        SELECT 1 FROM capybara.outbox o WHERE o.org_id=c.org_id
          AND o.queue=${EXTERNAL_CALLS_QUEUE} AND o.job_name=${EXTERNAL_CALL_JOBS.stop}
          AND o.data->>'conversationId'=c.id
          AND NOT ${stoppedTurnFinishedAt(who.orgId, who.conversationId, sql`(o.data->>'seq')::bigint`)}
      )
    LIMIT 2
  `.execute(db.db);
  return rows.length === 1 ? rows[0] : undefined;
}

/** Caller holds the conversation and has verified the running tree and ready placement.
 * Count before matching identity so a stale or conflicting claim cannot look like idle. */
export async function currentLocalReadTurn(
  db: KernelDb,
  who: LocalOwner,
  treeId: string,
  placementId: string,
): Promise<{ turnId: string | null; deliveredSeq: string } | null> {
  const input = await settledInput(db, who, treeId);
  if (!input?.message_id) return null;
  // Two snapshots can both be idle on the same tree with a complete turn in between.
  const { deliveredSeq } = input;
  // An answered request stays open during delivery, including held retries.
  // Only host closure or the terminal turn settles that decision.
  const open = await db
    .selectFrom("device_host_decisions")
    .select([
      "kind",
      "account_id",
      "device_id",
      "conversation_id",
      "tree_id",
      "placement_id",
      "turn_id",
      "dispatched_at",
      sql<string | null>`decision->>'outcome'`.as("outcome"),
    ])
    .where("org_id", "=", who.orgId)
    .where((eb) =>
      eb.or([eb("conversation_id", "=", who.conversationId), eb("tree_id", "=", treeId)]),
    )
    .where("closed_at", "is", null)
    .orderBy("id")
    .limit(2)
    .forShare()
    .execute();
  if (input.state === "idle") return open.length === 0 ? { turnId: null, deliveredSeq } : null;
  const [message] = open;
  if (
    open.length !== 1 ||
    message?.kind !== "message" ||
    message.account_id !== who.accountId ||
    message.device_id !== who.deviceId ||
    message.conversation_id !== who.conversationId ||
    message.tree_id !== treeId ||
    message.placement_id !== placementId ||
    message.turn_id !== input.message_id ||
    !message.dispatched_at ||
    message.outcome !== "accepted"
  )
    return null;
  try {
    const current = await currentTurn(db.db, who, treeId, message.turn_id);
    return current === placementId ? { turnId: message.turn_id, deliveredSeq } : null;
  } catch (error) {
    if (error instanceof ApiError && error.code === "conversation.request_closed") return null;
    throw error;
  }
}
