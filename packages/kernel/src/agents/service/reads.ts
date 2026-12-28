import { randomInt } from "node:crypto";
import { ApiError } from "../../errors.js";
import type { AgentView } from "../agent-lookup.js";
import { normalizeStoredDefinition } from "../definition.js";
import { type AgentAvatar, type AvatarInput, isBuiltinPresetId, PRESET_IDS } from "../profile.js";
import { loadTemplates } from "../templates.js";
import { notFound, pinnedThemeAvatar } from "./helpers.js";
import type { AgentsHost } from "./host.js";
import type { AgentVersion, AgentVersionSummary } from "./types.js";

/**
 * The stored value of an avatar input (theme brand coverage spec §4): a built-in preset id is
 * always accepted, also while the theme hides it (hidden only means "not offered"); a theme
 * preset key only while it is a preset of `orgId`'s effective default theme, stored pinned to
 * that theme version; else 400 `agent.avatar_unavailable`. The key is looked up among the writing
 * org's presets only, never across themes, so no org can pick another org's theme preset. An
 * upload passes through (its own checks bind it). A read: call it before the write's
 * transaction.
 */
export async function resolveAvatarInput(
  host: AgentsHost,
  orgId: string,
  input: AvatarInput,
): Promise<NonNullable<AgentAvatar>> {
  if (input.kind === "upload") return { kind: "upload", uploadId: input.uploadId };
  if (isBuiltinPresetId(input.id)) return { kind: "preset", id: input.id };
  const p = (await host.themes.avatarPresets(orgId)).presets.find((x) => x.key === input.id);
  if (p === undefined) {
    throw new ApiError(
      "agent.avatar_unavailable",
      `Avatar preset ${input.id} is not offered in this organization; choose one of the presets the picker shows`,
    );
  }
  return pinnedThemeAvatar(p);
}

/**
 * The avatar of an agent created without one (theme brand coverage spec §4): uniform over the
 * built-ins the org's effective default theme does not hide plus that theme's presets (pinned);
 * null (no avatar: the initial) when none is visible. A read, before the create's transaction.
 */
export async function randomAvatar(host: AgentsHost, orgId: string): Promise<AgentAvatar> {
  const { hidden, presets } = await host.themes.avatarPresets(orgId);
  const pool: NonNullable<AgentAvatar>[] = [
    ...PRESET_IDS.filter((id) => !hidden.includes(id)).map((id) => ({
      kind: "preset" as const,
      id,
    })),
    ...presets.map(pinnedThemeAvatar),
  ];
  return pool.length === 0 ? null : (pool[randomInt(pool.length)] ?? null);
}

/**
 * `views` with `createdFrom.available` set (ruling P4-8): whether each recorded template is
 * still usable in the org. One template read for all of them; only the agents API calls it.
 */
export async function withTemplateLinks<T extends AgentView>(
  host: AgentsHost,
  orgId: string,
  views: T[],
): Promise<T[]> {
  const ids = [
    ...new Set(views.flatMap((v) => (v.createdFrom === null ? [] : [v.createdFrom.templateId]))),
  ];
  if (ids.length === 0) return views;
  const usable = await loadTemplates(host.db, orgId, ids);
  return views.map((v) =>
    v.createdFrom === null
      ? v
      : {
          ...v,
          createdFrom: { ...v.createdFrom, available: usable.has(v.createdFrom.templateId) },
        },
  );
}

/** One read transaction for the HTTP list and its template availability. */
export async function listVisibleWithTemplateLinks(
  host: AgentsHost,
  orgId: string,
  viewerAccountId: string | null,
): Promise<AgentView[]> {
  return host.withTemplateLinks(orgId, await host.listVisible(orgId, viewerAccountId));
}

/** Reads a specific version without visibility checks (caller's responsibility); missing -> `agent.not_found`. */
export async function getVersion(
  host: AgentsHost,
  agentId: string,
  version: number,
): Promise<AgentVersion> {
  const r = await host.db
    .selectFrom("agent_versions")
    .select(["version", "definition", "created_by", "created_at"])
    .where("agent_id", "=", agentId)
    .where("version", "=", version)
    .executeTakeFirst();
  if (!r) throw notFound();
  return {
    version: r.version,
    definition: normalizeStoredDefinition(r.definition),
    createdBy: r.created_by,
    createdAt: r.created_at,
  };
}

/** Lists version summaries, newest first (without visibility checks; caller's responsibility). */
export async function listVersions(
  host: AgentsHost,
  agentId: string,
): Promise<AgentVersionSummary[]> {
  const rows = await host.db
    .selectFrom("agent_versions")
    .select(["version", "created_by", "created_at"])
    .where("agent_id", "=", agentId)
    .orderBy("version", "desc")
    .execute();
  return rows.map((r) => ({
    version: r.version,
    createdBy: r.created_by,
    createdAt: r.created_at,
  }));
}
