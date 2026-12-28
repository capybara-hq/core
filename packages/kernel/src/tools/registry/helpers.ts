import { createHash } from "node:crypto";
import type { ConversationSource, ToolSpec } from "@capybara-hq/plugin-sdk";
import type { SubagentTools } from "../../agents/definition.js";
import { estimateTokens } from "../../runtime/context/tokens.js";
import { BASH_COMPANION_TOOLS, BUILTIN } from "../builtin-names.js";
import { canonicalJson } from "../canonical-json.js";
import type { BuiltinTool, ResolvedTool } from "./types.js";

/** The first 16 hex digits of sha256(canonicalJson(v)): a fingerprint independent of key order. */
export function contentHash(v: unknown): string {
  return createHash("sha256").update(canonicalJson(v)).digest("hex").slice(0, 16);
}

/**
 * `ToolSpec` fields the model never sees: the display-only `title`, `keyArgs` (UI refresh B) and
 * `inputView` (streaming input preview), and an extension tool's own time limit `timeoutMs`. Left
 * out of the definition fingerprint, so adding or changing them never changes
 * `model_call.request.tools`, never sends a connector tool to drift review and never invalidates a
 * remembered grant.
 */
export const NON_MODEL_SPEC_FIELDS = ["title", "keyArgs", "inputView", "timeoutMs"] as const;

/** A tool spec without its {@link NON_MODEL_SPEC_FIELDS} (non-objects unchanged). */
export function withoutNonModelFields<T>(spec: T): T {
  if (spec === null || typeof spec !== "object" || Array.isArray(spec)) return spec;
  const out = { ...(spec as Record<string, unknown>) };
  for (const f of NON_MODEL_SPEC_FIELDS) delete out[f];
  return out as T;
}

/**
 * Tool definition fingerprint: {@link contentHash} of the spec without the fields the model never
 * sees ({@link NON_MODEL_SPEC_FIELDS}). Specs without them hash exactly as before.
 */
export function specHash(spec: unknown): string {
  return contentHash(withoutNonModelFields(spec));
}

/**
 * An extension tool's own time limit ({@link ToolSpec.timeoutMs}, checked at registration), as
 * the resolved tool's `timeoutMs`; nothing when it declares none (the pipeline then uses
 * `tools.timeoutMs`).
 */
export function pluginToolTimeout(spec: ToolSpec): Pick<ResolvedTool, "timeoutMs"> {
  const ms = spec.timeoutMs;
  return ms === undefined ? {} : { timeoutMs: () => ms };
}

/** Why an extension tool limited by `spec.sources` is not offered in a `source` conversation. */
export const sourceHiddenReason = (source: ConversationSource): string =>
  `Not available in ${source} conversations`;

/** Estimated token count of the model-visible tool definition fields (same basis as request estimation). */
export function estimateToolTokens(tools: readonly ResolvedTool[]): number {
  return estimateTokens(
    [],
    [],
    tools.map((t) => ({
      name: t.key,
      description: t.spec.description,
      inputSchema: t.spec.inputSchema,
    })),
  );
}

export function sourceId(s: ResolvedTool["source"]): string {
  switch (s.kind) {
    case "builtin":
      return `builtin:${s.name}`;
    case "plugin":
      return `plugin:${s.plugin}:${s.name}`;
    case "connector":
      return `connector:${s.connectorId}:${s.name}`;
  }
}

/** A builtin as a resolved tool (with `spec`, which `Agent` builds per definition). */
export const builtinTool = (b: BuiltinTool, spec: ToolSpec): ResolvedTool => ({
  key: b.spec.name,
  source: { kind: "builtin", name: b.spec.name },
  spec,
  specHash: specHash(spec),
  defaultPolicy: b.defaultPolicy,
  ...(b.timeoutMs !== undefined && { timeoutMs: b.timeoutMs }),
  ...(b.spillChars !== undefined && { spillChars: b.spillChars }),
  ...(b.callPolicy !== undefined && { callPolicy: b.callPolicy }),
});

/**
 * `tools` narrowed by a sub-agent's key filter (tools default-on spec §4): `deny` keys removed,
 * and with `allow` only its keys kept. `TaskOutput` / `TaskStop` / `TaskList` follow `Bash`, as they come with
 * it. Without a filter the list is returned as it is.
 */
export function filterSubagentTools(
  tools: ResolvedTool[],
  filter: SubagentTools | undefined,
): ResolvedTool[] {
  if (filter === undefined) return tools;
  const companions = new Set<string>(BASH_COMPANION_TOOLS);
  const deny = new Set(filter.deny ?? []);
  const allow = filter.allow === undefined ? null : new Set(filter.allow);
  const keep = (key: string): boolean => !deny.has(key) && (allow === null || allow.has(key));
  return tools.filter((t) => (companions.has(t.key) ? keep(BUILTIN.Bash) : keep(t.key)));
}
