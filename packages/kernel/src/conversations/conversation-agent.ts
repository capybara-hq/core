import type { ConversationKind } from "../db/kernel-schema.js";

/** The kinds that run an agent: every kind but 'external' (0226). */
export type AgentConversationKind = Exclude<ConversationKind, "external">;

/**
 * The agent of a conversation row read by code that reaches only agent conversations: it filters
 * by kind, or it starts from a run, a queue or an approval (an external conversation has none).
 * `conversations_external_shape` makes `agent_id` non-null for every kind but 'external', so a null
 * here is a kernel bug and throws.
 */
export function agentIdOf(row: { agent_id: string | null }): string {
  if (row.agent_id === null) {
    throw new Error("an external conversation reached code that needs a conversation's agent");
  }
  return row.agent_id;
}

/** `kind` as an agent conversation's kind; throws for 'external', like {@link agentIdOf}. */
export function agentKindOf(kind: ConversationKind): AgentConversationKind {
  if (kind === "external") {
    throw new Error("an external conversation reached code that needs a conversation's agent");
  }
  return kind;
}

/** {@link agentIdOf} for a conversation view (`ConversationView.agentId`). */
export function agentIdOfView(view: { agentId: string | null }): string {
  return agentIdOf({ agent_id: view.agentId });
}
