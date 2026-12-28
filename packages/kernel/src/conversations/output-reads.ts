import type { Selectable } from "kysely";
import type { ConversationKind, ConversationsTable } from "../db/kernel-schema.js";
import type { KernelDb } from "../infra/database/kernel-db.js";
import { type HintPublisher, publishConversationState } from "../invalidation/audiences.js";
import type { ConversationEvent, ConversationEventBody } from "./events.js";

/** Match the thread's committed non-narration prose. Drafts never reach the log. */
export function isOutputReply(kind: ConversationKind, event: ConversationEventBody): boolean {
  if (kind === "external") {
    return (
      event.type === "external_message" &&
      event.payload.role === "assistant" &&
      event.payload.text.trim() !== ""
    );
  }
  if (kind !== "chat" || event.type !== "assistant_message") return false;
  const { content } = event.payload;
  return (
    !content.some((block) => block.type === "tool_call") &&
    content.some((block) => block.type === "text" && block.text.trim() !== "")
  );
}

type LockedConversation = Pick<
  Selectable<ConversationsTable>,
  "id" | "org_id" | "account_id" | "kind" | "parent_conversation_id" | "deleted_at"
>;

/**
 * Under EventLog.write's conversation lock, project only the inserted events. The creation
 * source is independent of whether the owner can continue the conversation in the Web UI.
 */
export async function projectOutputReads(
  db: KernelDb,
  hints: HintPublisher | undefined,
  conversation: LockedConversation,
  inserted: Iterable<ConversationEvent>,
): Promise<void> {
  if (conversation.deleted_at !== null || conversation.parent_conversation_id !== null) return;
  let latest = 0;
  for (const event of inserted) {
    if (event.seq > latest && isOutputReply(conversation.kind, event)) latest = event.seq;
  }
  if (latest === 0) return;
  const advanced = await db
    .insertInto("conversation_output_reads")
    .values({
      org_id: conversation.org_id,
      conversation_id: conversation.id,
      account_id: conversation.account_id,
      latest_seq: latest,
    })
    .onConflict((oc) =>
      oc
        .columns(["org_id", "conversation_id", "account_id"])
        .doUpdateSet({ latest_seq: latest })
        .whereRef("conversation_output_reads.latest_seq", "<", "excluded.latest_seq"),
    )
    .returning("account_id")
    .executeTakeFirst();
  if (advanced && hints) publishConversationState(hints, advanced.account_id);
}
