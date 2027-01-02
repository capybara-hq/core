import { afterCommit } from "../../infra/database/after-commit.js";
import type { EventLog } from "../event-log.js";

export async function answerNotice(
  events: Pick<EventLog, "appendInReport" | "notify">,
  conversationId: string,
  requestId: string,
  decisionId: string,
  code: "allow_declined" | "allow_expired" | "answer_uncertain",
) {
  const result = await events.appendInReport(conversationId, [
    {
      type: "external_notice",
      idemKey: `local-answer:${decisionId}:${code}`,
      payload: {
        noticeId: decisionId,
        requestId,
        code,
      },
    },
  ]);
  const event = result.events[0];
  if (event && result.fresh[0]) afterCommit(() => events.notify(conversationId, event.seq));
}

// A fallback never changes the fact that the original approval expired.
// Only a confirmed answer to an open request can refine that explanation.
export function receiptNotice(
  events: EventLog,
  conversationId: string,
  requestId: string,
  decisionId: string,
  row: { decision: unknown; closed_at: Date | null },
  receipt: "accepted" | "already_handled" | "uncertain",
) {
  if (row.closed_at) return;
  const automatic = (row.decision as { appliedBy?: string }).appliedBy === "kernel";
  if (receipt === "uncertain") {
    if (!automatic)
      return answerNotice(events, conversationId, requestId, decisionId, "answer_uncertain");
  } else if (automatic) {
    return answerNotice(events, conversationId, requestId, decisionId, "allow_declined");
  }
}
