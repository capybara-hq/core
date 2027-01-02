import { sql } from "kysely";
import type { EventLog } from "../../event-log.js";
export type SendResult =
  | "cancelled"
  | "expired"
  | "unavailable"
  | "signed_out"
  | "archived"
  | "uncertain";
export async function recordSendResult(
  eventLog: Pick<EventLog, "appendIn">,
  conversationId: string,
  messageId: string,
  outcome: SendResult,
  stopUnconfirmed = false,
) {
  const [event] = await eventLog.appendIn(conversationId, [
    {
      type: "external_send_result",
      idemKey: `local-send:${messageId}`,
      payload: { messageId, outcome, ...(stopUnconfirmed && { stopUnconfirmed }) },
    },
  ]);
  return event?.seq ?? null;
}

// Only a *closed* negative receipt proves the host did not execute the message.
export const refused = sql<boolean>`m.closed_at IS NOT NULL AND m.decision->>'outcome' IN
 ('tree_gone','placement_sealed','reconciliation_pending','unsent')`;
