import type { LocalAgentModeSpec, LocalAgentSpec } from "./conversation-target.js";

export function findMode(spec: LocalAgentSpec, mode: string): LocalAgentModeSpec {
  const row = spec.modes.find((m) => m.id === mode);
  if (!row) throw new TypeError("Unsupported mode for this agent");
  return row;
}

/** Resolve defaults only for policy calls. A digest always needs an explicit mode. */
export function selectLocalAgentMode(
  spec: LocalAgentSpec,
  initiator: "person" | "agent",
  mode?: string,
): LocalAgentModeSpec {
  if (initiator !== "person" && initiator !== "agent") throw new TypeError("Unknown initiator");
  const fallback = initiator === "agent" ? spec.agentDefault : spec.personDefault;
  const selected = mode === undefined ? fallback : mode;
  if (selected === undefined)
    throw new TypeError("Choose a mode for agent work on this local agent");
  return findMode(spec, selected);
}
