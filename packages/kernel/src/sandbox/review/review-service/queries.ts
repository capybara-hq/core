import type { KernelDb } from "../../../infra/database/kernel-db.js";
import { writtenPaths } from "../rules.js";
import { isSessionGrantableRule } from "../types.js";
import { WRITE_TOOLS, WRITTEN_EVENTS_READ, type WrittenTreeFacts, writePathsOf } from "./types.js";

/**
 * The root conversation of the tree `conversationId` belongs to, by walking
 * `parent_conversation_id`: the person's messages and the session grants live there, so a caller
 * that names a sub-agent's conversation still reviews against what the person asked for, never
 * against agent-authored task text. The input is normally the root already (one query).
 */
export async function rootConversationOf(
  db: KernelDb["db"],
  orgId: string,
  conversationId: string,
): Promise<string> {
  let id = conversationId;
  // a tree is shallow (`subagents.maxDepth`); the cap only guards a corrupted parent chain
  for (let depth = 0; depth < 64; depth++) {
    const row = await db
      .selectFrom("conversations")
      .select(["kind", "parent_conversation_id"])
      .where("id", "=", id)
      .where("org_id", "=", orgId)
      .executeTakeFirst();
    // a missing conversation (or one deleted meanwhile) is left to the reads that follow
    if (row === undefined || row.kind !== "subagent" || row.parent_conversation_id === null) {
      return id;
    }
    id = row.parent_conversation_id;
  }
  return id;
}

/**
 * The rule classes the root conversation holds session grants for (`command:<ruleId>` rows).
 * Command grants carry no tool-spec fingerprint: the approval records the rule, not the command.
 * Only a concrete grantable class counts: a stored catch-all or never-session class (old data)
 * covers nothing.
 */
export async function grantedRules(
  db: KernelDb["db"],
  rootConversationId: string,
): Promise<Set<string>> {
  const rows = await db
    .selectFrom("conversation_tool_grants")
    .select("tool_key")
    .where("conversation_id", "=", rootConversationId)
    .where("tool_key", "like", "command:%")
    .execute();
  const rules = rows.map((r) => r.tool_key.slice("command:".length));
  return new Set(rules.filter((rule) => isSessionGrantableRule(rule)));
}

/**
 * The absolute paths the conversation tree's own tool calls wrote — the root's and every
 * sub-agent's: `Write` / `Edit` targets and the write targets (downloads and copies included) of
 * their `Bash` lines, from the latest {@link WRITTEN_EVENTS_READ} assistant messages of the tree.
 * All agents of a tree share the device, so a file one of them wrote is code the run produced,
 * whoever runs it (hardening spec R1).
 */
export async function writtenInTree(
  db: KernelDb["db"],
  orgId: string,
  rootConversationId: string,
  facts: WrittenTreeFacts,
): Promise<string[]> {
  // org-filter: tree CTE filters conversations by org_id = orgId
  const rows = await db
    .withRecursive("tree(id)", (recursiveDb) =>
      recursiveDb
        .selectFrom("conversations")
        .select("id")
        .where("id", "=", rootConversationId)
        .where("org_id", "=", orgId)
        .unionAll((q) =>
          q
            .selectFrom("conversations as c")
            .innerJoin("tree", "tree.id", "c.parent_conversation_id")
            .select("c.id")
            .where("c.org_id", "=", orgId),
        ),
    )
    .selectFrom("conversation_events")
    .select("payload")
    .where("conversation_id", "in", (q) => q.selectFrom("tree").select("id"))
    .where("type", "=", "assistant_message")
    .orderBy("created_at", "desc")
    .limit(WRITTEN_EVENTS_READ)
    .execute();
  const written = new Set<string>();
  for (const row of rows) {
    for (const call of toolCallsOf(row.payload)) {
      if (WRITE_TOOLS.has(call.name)) {
        for (const path of writePathsOf(call.name, call.input)) {
          written.add(path.startsWith("/") ? path : `${facts.workspace}/${path}`);
        }
      } else if (call.name === "Bash" && typeof call.command === "string") {
        for (const path of writtenPaths(call.command, facts)) written.add(path);
      }
    }
  }
  return [...written];
}

/** The tool calls of an `assistant_message` payload, with the fields the review reads. */
function toolCallsOf(payload: unknown): { name: string; input: unknown; command?: unknown }[] {
  const content = (payload as { content?: unknown } | null)?.content;
  if (!Array.isArray(content)) return [];
  return content.flatMap((b) => {
    if (b === null || typeof b !== "object") return [];
    const block = b as { type?: unknown; name?: unknown; input?: unknown };
    if (block.type !== "tool_call" || typeof block.name !== "string") return [];
    const input = (block.input ?? {}) as { file_path?: unknown; command?: unknown };
    return [{ name: block.name, input: block.input, command: input.command }];
  });
}
