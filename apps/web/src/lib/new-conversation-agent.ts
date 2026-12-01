import type { Agent } from "./agents";
import type { ConversationGroup } from "./conversations";

/**
 * The agents in the row's order: by this person's most recent conversation with each (the sidebar's
 * groups, most recent first), then by name. Returns the order and the ids that have a recent
 * conversation (the panel's "Recently used" section), most recent first.
 */
export function orderAgents(
  agents: Agent[],
  groups: readonly Pick<ConversationGroup, "agent">[],
  locale: string,
): { ordered: Agent[]; recent: string[] } {
  const usable = new Set(agents.map((a) => a.id));
  const recent: string[] = [];
  for (const g of groups) {
    if (usable.has(g.agent.id) && !recent.includes(g.agent.id)) recent.push(g.agent.id);
  }
  const rank = new Map(recent.map((id, i) => [id, i]));
  const ordered = [...agents].sort((a, b) => {
    const ra = rank.get(a.id) ?? Number.POSITIVE_INFINITY;
    const rb = rank.get(b.id) ?? Number.POSITIVE_INFINITY;
    if (ra !== rb) return ra - rb;
    return a.definition.name.localeCompare(b.definition.name, locale);
  });
  return { ordered, recent };
}
