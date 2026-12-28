import { createHash } from "node:crypto";
import type { ModelRequest, ToolDefinition } from "@capybara-hq/plugin-sdk";
import type { AgentDefinition } from "../../../agents/definition.js";
import type { ConversationEvent } from "../../../conversations/events.js";
import { catalogText, isAlwaysLoaded } from "../../../tools/builtins/tool-search.js";
import { type SkillsSnapshot, snapshotSystemText } from "../skills.js";
import { BEHAVIOR_RULES, type RequestTool } from "./types.js";

function compareToolKeys(a: RequestTool, b: RequestTool): number {
  if (a.key < b.key) return -1;
  if (a.key > b.key) return 1;
  return 0;
}

/**
 * The tool keys loaded in the log under tool search, in order of first appearance by seq: the union
 * of every `tool_result.loadedTools` (what `ToolSearch` loaded) and every
 * `user_message.payload.connectorMentions[].loadedTools` (a mentioned connector's offered tools,
 * composer inline tokens spec §3.5). Read only when the step runs with tool search; a key the step
 * does not offer is ignored by the caller. The compaction boundary is not looked at: loaded tools
 * stay loaded after a summary (the model may keep using them from the summary, and the tool list
 * sent is append-only).
 */
export function loadedToolKeys(events: readonly ConversationEvent[]): string[] {
  const out = new Set<string>();
  for (const e of [...events].sort((a, b) => a.seq - b.seq)) {
    if (e.type === "tool_result") {
      for (const k of e.payload.loadedTools ?? []) out.add(k);
    } else if (e.type === "user_message") {
      for (const m of e.payload.connectorMentions ?? []) {
        for (const k of m.loadedTools) out.add(k);
      }
    }
  }
  return [...out];
}

/** SHA-256 hex digest of the system blocks' text (hashed as a JSON array to preserve block boundaries). */
export function hashSystem(system: ModelRequest["system"]): string {
  return createHash("sha256")
    .update(JSON.stringify(system.map((s) => s.text)))
    .digest("hex");
}

export interface SystemAndToolsResult {
  system: ModelRequest["system"];
  tools: RequestTool[];
  toolDefinitions: ToolDefinition[];
  catalog: RequestTool[] | undefined;
}

/**
 * Builds the `system` prompt blocks and resolved tool definitions for a request, applying sub-agent
 * instructions from `subagent_started`, initial system skills catalog, and ToolSearch deferral.
 */
export function buildSystemAndTools(input: {
  events: readonly ConversationEvent[];
  agent: AgentDefinition;
  systemSkills: (ConversationEvent & { type: "skills_catalog"; payload: SkillsSnapshot }) | null;
  tools: readonly RequestTool[] | undefined;
  toolSearch: boolean | undefined;
}): SystemAndToolsResult {
  // A sub-agent (phase C, spec §6.3): preamble and instructions are frozen in its
  // `subagent_started`, so its requests come from its own log, never from `agent_versions`.
  const started = input.events.find((e) => e.type === "subagent_started");
  const base =
    started?.type === "subagent_started"
      ? `${BEHAVIOR_RULES}\n\n${started.payload.preamble}\n\n${started.payload.definition.instructions}`
      : `${BEHAVIOR_RULES}\n\n${input.agent.instructions}`;
  const system: ModelRequest["system"] = [
    {
      text: input.systemSkills
        ? `${base}\n\n${snapshotSystemText(input.systemSkills.payload)}`
        : base,
      cache: true,
    },
  ];
  const sorted = [...(input.tools ?? [])].sort(compareToolKeys);
  let tools = sorted;
  let catalog: RequestTool[] | undefined;
  if (input.toolSearch === true && sorted.length > 0) {
    const deferred = sorted.filter((t) => !isAlwaysLoaded(t.key));
    const byKey = new Map(deferred.map((t) => [t.key, t]));
    const loaded = loadedToolKeys(input.events).flatMap((k) => byKey.get(k) ?? []);
    tools = [...sorted.filter((t) => isAlwaysLoaded(t.key)), ...loaded];
    if (deferred.length > 0) {
      catalog = deferred;
      system.push({ text: catalogText(deferred), cache: true });
    }
  }
  // Only expose model-visible fields: connectorData and other extension metadata are excluded.
  const toolDefinitions = tools.map(
    (t): ToolDefinition => ({
      name: t.key,
      description: t.spec.description,
      inputSchema: t.spec.inputSchema,
    }),
  );
  return { system, tools, toolDefinitions, catalog };
}
