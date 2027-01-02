import { afterCommit } from "../../infra/database/after-commit.js";
import type { EventLog } from "../event-log.js";

export async function answerNotice(
  events: Pick<EventLog, "appendInReport" | "notify">,
  conversationId: string,
  requestId: string,
  decisionId: string,
  code: "allow_declined" | "allow_expired" | "answer_uncertain",
  pending = false,
) {
  const result = await events.appendInReport(conversationId, [
    {
      type: "external_notice",
      idemKey: `local-answer:${decisionId}:${pending ? "pending" : code}`,
      payload: {
        noticeId: decisionId,
        requestId,
        code,
        ...(pending && { pending: true as const }),
      },
    },
  ]);
  const event = result.events[0];
  if (event && result.fresh[0]) afterCommit(() => events.notify(conversationId, event.seq));
}
