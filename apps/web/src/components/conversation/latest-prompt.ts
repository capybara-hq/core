import { type ConversationEvent, refId } from "../../lib/conversations";
import type { ThreadEntry } from "../../lib/process";

export function latestPromptOf(
  entries: readonly ThreadEntry[],
  events: readonly ConversationEvent[],
  orgId: string,
  conversationId: string,
) {
  const entry = entries.findLast((e) => e.kind === "user" && !e.sender);
  if (entry?.kind !== "user") return;
  // Use the bubble's display runs, never the placeholder source, instructions or reference IDs.
  const body =
    entry.segments
      ?.map((part) => {
        if (typeof part === "string") return part;
        return part.kind === "skill" && !part.label.startsWith("/") ? `/${part.label}` : part.label;
      })
      .join("") ?? entry.text;
  // messageFiles substitutes the ref ID for a missing name. Only pin a supplied label
  // belonging to an upload still displayed after inline tokens have been removed.
  const uploadName = () => {
    if (!entry.files.length) return;
    const event = events.findLast((event) => event.seq === entry.seq);
    if (event?.type !== "user_message") return;
    for (const block of event.payload.content) {
      if (
        (block.type === "image" || block.type === "document" || block.type === "file") &&
        block.name?.trim() &&
        entry.files.some((file) => file.attachmentId === refId(block.source))
      ) {
        return block.name;
      }
    }
  };
  const attachment = entry.attachments[0];
  const text =
    [entry.skill?.label, body].filter(Boolean).join(" ").trim() ||
    uploadName() ||
    entry.projectFiles?.[0] ||
    entry.conversationRefs?.[0]?.title ||
    (attachment && `@${attachment.name} · ${attachment.appName}`);
  if (!text?.trim()) return;
  return { key: `${orgId}:${conversationId}:${entry.key}`, rowKey: entry.key, text };
}
