import { createHash } from "node:crypto";
import { ApiError } from "../../errors.js";
import type { ApprovalScope } from "../../extensions/revision-grants.js";
import type { ThemePreview } from "../../themes/theme-usage.js";
import { nameConflictError } from "../component-scope.service.js";
import type { ComponentKind } from "../component-state.js";
import type { PluginScope } from "../scope.js";

/**
 * What a scope change or a deployment-level disable would take away (spec §5 rule 8): the orgs
 * that have the plugin on now (a live install) and would no longer want it, each with its agents
 * that use the plugin's skills, connectors or agent templates and the number of connectors it
 * created there, which stay as the org's own; and the orgs that would newly want it where its
 * extension has no valid config for the org: the sync installs it there too and it shows
 * `needs_config` until the org's config is set. `scopeHash` is confirmed with the change.
 */
export interface ScopePreview {
  affected: {
    orgId: string;
    orgName: string;
    agents: { id: string; name: string }[];
    /** The connectors the plugin's install created there: they stay as the org's own. */
    connectorsKept: number;
  }[];
  needsConfig: string[];
  /**
   * A scope change only: the plugin's components with their own scope, which the change replaces
   * (they follow the plugin again, spec §5 rule 2).
   */
  replaced: { kind: ComponentKind; id: string; name: string }[];
  /**
   * The orgs the change would newly offer a skill of the plugin whose own skills already use its
   * name, or turn a theme of the plugin on in where another theme with its id is on (rule 10,
   * themes spec §6; `kind: "theme"` with the clashing themes in `themes`, `skills` empty): the
   * change is refused while there are any.
   */
  conflicts: {
    orgId: string;
    orgName: string;
    name: string;
    skills: string[];
    plugins: string[];
    /** Set for a theme id clash; absent for a skill. */
    kind?: "theme";
    /** A theme id clash: the clashing themes on in the org. */
    themes?: string[];
  }[];
  /**
   * The plugin's themes the change takes away from some orgs (themes spec §6): the orgs among
   * them whose default each is and how many people picked it. Absent when no theme is taken away.
   */
  themes?: ThemePreview[];
  scopeHash: string;
  /**
   * The target scope reaches orgs the live grant of the plugin's approved extension revision was
   * not approved for: its approval scope, which a scope review must extend before applying the
   * change. Absent when the target scope is covered.
   */
  grantScope?: { mode: ApprovalScope["mode"]; orgs: string[] };
  /** The maximum scope the person needs to review before applying this target. */
  scopeReview?: { plugin: string; approvalScope: ApprovalScope };
}

/** A scope change (`orgs` only with `named`) or a disable. */
export type ScopeTarget = { scope: PluginScope; orgs?: string[] } | { disabled: true };

/** The state a preview is computed against. */
export interface ScopeComputedTarget {
  scope: PluginScope;
  orgs: string[];
  disabled: boolean;
  /** A scope change: components with their own scope follow the plugin again (rule 2). */
  scopeChange: boolean;
}

export interface ScopeItemRow {
  id: string;
  name: string;
  scope: PluginScope;
  builtin: boolean;
  disabled: boolean;
  latest_version: string;
  owner_org_id: string | null;
  shareable: boolean;
}

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const notFound = () => new ApiError("catalog.item_not_found", "Catalog item not found");
export const builtinError = () =>
  new ApiError(
    "plugin.builtin",
    "This plugin is built in: it is on in every organization and its scope cannot be changed or disabled",
  );

/** The hash of a preview: sha256 over its sorted JSON, the target included. */
export function scopeHash(target: ScopeComputedTarget, p: Omit<ScopePreview, "scopeHash">): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        target: { ...target, orgs: [...target.orgs].sort() },
        affected: [...p.affected]
          .sort((a, b) => a.orgId.localeCompare(b.orgId))
          .map((a) => ({
            ...a,
            agents: [...a.agents].sort((x, y) => x.id.localeCompare(y.id)),
          })),
        needsConfig: [...p.needsConfig].sort(),
        replaced: [...p.replaced].sort((a, b) => a.id.localeCompare(b.id)),
        conflicts: [...p.conflicts].sort((a, b) => a.orgId.localeCompare(b.orgId)),
        // only when present: a preview without themes keeps the hash it had before themes
        ...(p.themes !== undefined && { themes: p.themes }),
      }),
    )
    .digest("hex");
}

/**
 * The refusal of a preview's conflicts: skill ones as `plugin.skill_conflict`, theme ones as
 * `theme.id_taken`; both at once as `plugin.skill_conflict` listing every clash (the skill details
 * first, then the theme ones `{ theme, orgId, themes, plugins }`), so none waits for a retry.
 */
export function conflictsError(conflicts: ScopePreview["conflicts"]): ApiError {
  const skills = conflicts.filter((c) => c.kind !== "theme");
  const themes = conflicts.filter((c) => c.kind === "theme").map(({ kind: _k, ...c }) => c);
  if (themes.length === 0) return nameConflictError(skills);
  const t = nameConflictError(themes, "theme");
  if (skills.length === 0) return t;
  const s = nameConflictError(skills);
  return new ApiError(s.code, `${s.message}\n${t.message}`, [
    ...(s.details ?? []),
    ...(t.details ?? []),
  ]);
}
