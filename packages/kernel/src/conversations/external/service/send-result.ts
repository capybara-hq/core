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
) {
  const [event] = await eventLog.appendIn(conversationId, [
    {
      type: "external_send_result",
      idemKey: `local-send:${messageId}`,
      payload: { messageId, outcome },
    },
  ]);
  return event?.seq ?? null;
}
