import { ApiError } from "../../errors.js";
import { OPERATION_ID } from "../../platform/operation.js";
import type { OrgAvatarPreset } from "../../themes/theme-state.js";
import {
  type AgentDefinition,
  canonicalDisabledSkills,
  canonicalDisabledTools,
  type PendingConnector,
} from "../definition.js";
import type { ProfileInput, ThemeAvatar } from "../profile.js";

/** A per-operation policy key of the `Platform` tool (Platform tool spec §6.2). */
const PLATFORM_PREFIX = "Platform:";

export const notFound = () => new ApiError("agent.not_found", "Agent not found");

/** The stored value of a theme preset the org offers: pinned to its theme version. */
export const pinnedThemeAvatar = (p: OrgAvatarPreset): ThemeAvatar => ({
  kind: "theme",
  themeId: p.themeId,
  version: p.version,
  preset: p.preset,
  file: p.file,
});

/**
 * The definition with its description (run context spec §3.5): `given` when the save gives one
 * (trimmed; empty removes it), else `kept` (the current version's).
 */
export function withDescription(
  definition: AgentDefinition,
  given: string | undefined,
  kept: string | undefined,
): AgentDefinition {
  const { description: _drop, ...rest } = definition;
  const next = given !== undefined ? given.trim() : kept;
  return next === undefined || next === "" ? rest : { ...rest, description: next };
}

/** A new agent has no id to bind an upload to yet: a client can only choose a preset on create. */
export function assertProfileWritable(profile: ProfileInput | undefined): void {
  if (profile?.avatar?.kind === "upload") {
    throw new ApiError(
      "validation_failed",
      "Choose a preset avatar when creating an agent; upload one afterwards",
      [{ path: "avatar.kind", message: "upload is not supported on create" }],
    );
  }
}

/**
 * May `toolPolicies` hold this key: one of the agent's tool keys, or `Platform:<operation>` when
 * `Platform` is among them (an unknown operation id is kept: a removed operation's policy is
 * harmless).
 */
export function isToolPolicyKey(key: string, toolKeys: ReadonlySet<string>): boolean {
  return (
    toolKeys.has(key) ||
    (toolKeys.has("Platform") &&
      key.startsWith(PLATFORM_PREFIX) &&
      OPERATION_ID.test(key.slice(PLATFORM_PREFIX.length)))
  );
}

/** Key-sorted JSON: jsonb does not preserve key order, so this compares definitions for changes. */
export function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v !== null && typeof v === "object") {
    const entries = Object.entries(v as Record<string, unknown>)
      .filter(([, x]) => x !== undefined)
      .sort(([a], [b]) => {
        if (a < b) return -1;
        if (a > b) return 1;
        return 0;
      });
    return `{${entries.map(([k, x]) => `${JSON.stringify(k)}:${canonical(x)}`).join(",")}}`;
  }
  return JSON.stringify(v);
}

/**
 * The pending connectors of a saved definition (ruling P4-6): absent from the request = the current
 * version's (an editor that does not know them never drops them); given = a subset of the current
 * ones, unchanged (only creating from a template adds them, only binding resolves them); `[]`
 * removes them all. Another entry -> 400 `validation_failed` at `pendingConnectors.<i>`.
 */
export function keepPendingConnectors(
  definition: AgentDefinition,
  given: readonly PendingConnector[] | undefined,
  current: readonly PendingConnector[] | undefined,
): AgentDefinition {
  const { pendingConnectors: _given, ...rest } = definition;
  const next = given ?? current ?? [];
  if (given !== undefined) {
    const known = new Map((current ?? []).map((c) => [c.key, canonical(c)]));
    const details = given.flatMap((c, i) =>
      known.get(c.key) === canonical(c)
        ? []
        : [
            {
              path: `pendingConnectors.${i}`,
              message: "pending connectors come only from a template; keep or remove them",
            },
          ],
    );
    if (details.length > 0) {
      throw new ApiError("validation_failed", "Invalid pending connectors", details);
    }
  }
  return next.length > 0 ? { ...rest, pendingConnectors: [...next] } : rest;
}

/**
 * `definition` with `disabledTools` and `disabledSkills` in their canonical forms (tools default-on
 * spec §2, skills default-on spec §4).
 */
export function withCanonicalTools(definition: AgentDefinition): AgentDefinition {
  return {
    ...definition,
    disabledTools: canonicalDisabledTools(definition.disabledTools ?? []),
    disabledSkills: canonicalDisabledSkills(definition.disabledSkills ?? []),
  };
}
