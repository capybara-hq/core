import type { Agent } from "./agents";

/**
 * Order usable agents by the viewer's history across locations, then by name. The panel
 * uses the same filtered history for Recently used.
 */
export function orderAgents(
  agents: Agent[],
  recentAgentIds: readonly string[],
  locale: string,
): { ordered: Agent[]; recent: string[] } {
  const usable = new Set(agents.map((a) => a.id));
  const recent = [...new Set(recentAgentIds)].filter((id) => usable.has(id));
  const rank = new Map(recent.map((id, i) => [id, i]));
  const ordered = [...agents].sort((a, b) => {
    const ra = rank.get(a.id) ?? Number.POSITIVE_INFINITY;
    const rb = rank.get(b.id) ?? Number.POSITIVE_INFINITY;
    if (ra !== rb) return ra - rb;
    return a.definition.name.localeCompare(b.definition.name, locale);
  });
  return { ordered, recent };
}
