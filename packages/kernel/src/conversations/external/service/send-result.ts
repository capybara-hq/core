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
      type: "external_notice",
      idemKey: `local-send:${messageId}`,
      payload: { noticeId: messageId, code: "local_send", outcome },
    },
  ]);
  return event?.seq ?? null;
}
