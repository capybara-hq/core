import { parseSkillMd, SKILL_ENTRY_FILE } from "@capybara-hq/plugin-sdk";
import { sql } from "kysely";
import { type DisabledSkillRef, skillDisabled } from "../../agents/definition.js";
import type { SkillManifest } from "../../db/kernel-schema.js";
import {
  builtinSkillIds,
  builtinSkillPlugins,
  linkedCopyIds,
  PLATFORM_SOURCE,
  platformSource,
  skillFileStore,
  skillIdsOf,
  skillVersionsById,
  usableSkills,
} from "../usable.js";
import type { SkillsHost } from "./host.js";
import {
  compareSkillSummaries,
  notFound,
  platformSummary,
  platformSummaryQuery,
  promotedSummary,
  summary,
  summaryQuery,
} from "./queries.js";
import {
  type ResolvedSkill,
  SKILL_BODY_MAX_BYTES,
  type SkillDetail,
  type SkillSummary,
} from "./types.js";

/**
 * Lists the org skill library, sorted by name: live `scope=org` skills except unpinned copies
 * linked to a platform skill, plus platform skills on in the org with their `linkedIds` and
 * `builtin` flags.
 */
export async function listSkills(host: SkillsHost, orgId: string): Promise<SkillSummary[]> {
  const db = host.db;
  const usable = await usableSkills(db, orgId);
  const orgIds = usable.filter((u) => u.origin === "org").map((u) => u.id);
  const platformIds = usable.filter((u) => u.origin === "platform").map((u) => u.id);
  // the org's own skills it promoted serving a newer platform version (ruling P3-4)
  const promotedTo = new Map(
    usable.flatMap((u) =>
      u.origin === "org" && u.platformSkillId !== undefined && u.source.startsWith(PLATFORM_SOURCE)
        ? [[u.id, u.platformSkillId] as const]
        : [],
    ),
  );
  // builtin plugins' skills (and the org's pinned copies of them): every agent has them
  const builtin = new Set(await builtinSkillIds(db, orgId));
  const own =
    orgIds.length === 0
      ? []
      : await Promise.all(
          (await summaryQuery(db).where("s.id", "in", orgIds).orderBy("s.name").execute()).map(
            async (r): Promise<SkillSummary> => {
              const to = promotedTo.get(r.id);
              const s = to === undefined ? summary(r) : await promotedSummary(db, r.id, to);
              return { ...s, builtin: builtin.has(r.id) };
            },
          ),
        );
  if (platformIds.length === 0) return own;
  const links = await db
    .selectFrom("skills")
    .select(["id", "platform_skill_id"])
    .where("org_id", "=", orgId)
    .where("scope", "=", "org")
    .where("deleted_at", "is", null)
    .where("pinned_version", "is", null)
    .where("platform_skill_id", "in", platformIds)
    .orderBy("id")
    .execute();
  const linked = new Map<string, string[]>();
  for (const l of links) {
    const k = l.platform_skill_id as string;
    linked.set(k, [...(linked.get(k) ?? []), l.id]);
  }
  const platform = (await platformSummaryQuery(db).where("p.id", "in", platformIds).execute()).map(
    (r) => ({
      ...platformSummary(r),
      linkedIds: linked.get(r.id) ?? [],
      builtin: builtin.has(r.id),
    }),
  );
  return [...own, ...platform].sort(compareSkillSummaries);
}

/**
 * Lists an agent's own skills (`shared: false`, with `sharePending`) plus the org skills the agent
 * shared (`origin_agent_id`; `shared: true`), sorted by name.
 */
export async function listOwnSkillsForAgent(
  host: SkillsHost,
  orgId: string,
  agentId: string,
): Promise<(SkillSummary & { sharePending: boolean; shared: boolean })[]> {
  const db = host.db;
  const [skills, shared] = await Promise.all([
    host.listForAgent(orgId, agentId),
    summaryQuery(db)
      .where("s.org_id", "=", orgId)
      .where("s.scope", "=", "org")
      .where("s.origin_agent_id", "=", agentId)
      .where("s.deleted_at", "is", null)
      .execute(),
  ]);
  const pending =
    skills.length === 0
      ? []
      : await db
          .selectFrom("skill_change_requests")
          .select("skill_id")
          .where("org_id", "=", orgId)
          .where("kind", "=", "share")
          .where("status", "=", "pending")
          .where(
            "skill_id",
            "in",
            skills.map((s) => s.id),
          )
          .execute();
  const ids = new Set(pending.map((r) => r.skill_id));
  return [
    ...skills.map((s) => ({ ...s, sharePending: ids.has(s.id), shared: false })),
    ...shared.map((r) => ({ ...summary(r), sharePending: false, shared: true })),
  ].sort(compareSkillSummaries);
}

/** Lists live agent-scoped skills automatically active for `agentId`, sorted by name. */
export async function listSkillsForAgent(
  host: SkillsHost,
  orgId: string,
  agentId: string,
): Promise<SkillSummary[]> {
  const rows = await summaryQuery(host.db)
    .where("s.org_id", "=", orgId)
    .where("s.scope", "=", "agent")
    .where("s.agent_id", "=", agentId)
    .where("s.deleted_at", "is", null)
    .orderBy("s.name")
    .execute();
  return rows.map(summary);
}

/** Returns a skill's detail along with how many live agents in the org disable it (`agentsOff`). */
export async function getSkill(
  host: SkillsHost,
  orgId: string,
  skillId: string,
): Promise<SkillDetail & { agentsOff: number }> {
  const detail = await host.detail(orgId, skillId);
  return { ...detail, agentsOff: await countAgentsOff(host, orgId, detail) };
}

/**
 * Counts how many of the org's live agents turn the skill off in their current version (skills
 * default-on spec §10: "N agents turned it off"): matched by the rule of `agentSkills` against the
 * skill as the org's usable set holds it. A builtin skill, one not usable in the org and an org
 * skill for the agent that shared it count 0.
 */
async function countAgentsOff(
  host: SkillsHost,
  orgId: string,
  skill: SkillDetail,
): Promise<number> {
  const db = host.db;
  const usable = await usableSkills(db, orgId);
  const linked = await linkedCopyIds(
    db,
    orgId,
    usable.flatMap((u) => (u.origin === "platform" ? [u.id] : [])),
  );
  const u = usable.find((x) => skillIdsOf(x, linked).includes(skill.id));
  if (u === undefined) return 0;
  const ids = skillIdsOf(u, linked);
  if (
    u.plugin !== null &&
    u.origin === "platform" &&
    (await builtinSkillPlugins(db)).has(u.plugin)
  ) {
    return 0;
  }
  const builtinIds = new Set(await builtinSkillIds(db, orgId));
  if (ids.some((id) => builtinIds.has(id))) return 0;
  const rows = await db
    .selectFrom("agents")
    .where("agents.is_direct", "=", false)
    .innerJoin("agent_versions", (j) =>
      j
        .onRef("agent_versions.agent_id", "=", "agents.id")
        .onRef("agent_versions.version", "=", "agents.current_version"),
    )
    .select([
      "agents.id",
      sql<unknown>`agent_versions.definition->'disabledSkills'`.as("disabled_skills"),
    ])
    .where("agents.org_id", "=", orgId)
    .where("agents.deleted_at", "is", null)
    .where(
      sql<boolean>`jsonb_array_length(coalesce(agent_versions.definition->'disabledSkills', '[]'::jsonb)) > 0`,
    )
    .execute();
  if (rows.length === 0) return 0;
  // the agent that shared an org skill always has it
  const sharedBy = await db
    .selectFrom("skills")
    .select("origin_agent_id")
    .where("org_id", "=", orgId)
    .where("scope", "=", "org")
    .where("deleted_at", "is", null)
    .where("id", "in", ids)
    .where("origin_agent_id", "is not", null)
    .execute();
  const sharers = new Set(sharedBy.map((r) => r.origin_agent_id as string));
  return rows.filter(
    (r) =>
      !sharers.has(r.id) &&
      Array.isArray(r.disabled_skills) &&
      skillDisabled(r.disabled_skills as DisabledSkillRef[], {
        plugin: u.plugin,
        name: u.name,
        ids,
      }),
  ).length;
}

/** Reads the skill detail (summary, versions, and current `SKILL.md` body) without `agentsOff`. */
export async function getSkillDetail(
  host: SkillsHost,
  orgId: string,
  skillId: string,
): Promise<SkillDetail> {
  const { summary: s, versions } = await host.resolve(orgId, skillId);
  const current = versions.find((v) => v.version === s.currentVersion);
  return {
    ...s,
    body: current ? await readSkillBody(host, orgId, current) : null,
    versions: versions.map((v) => ({
      version: v.version,
      description: v.manifest.description,
      files: v.manifest.files,
      createdBy: v.created_by,
      createdAt: v.created_at,
    })),
  };
}

/**
 * Resolves the skill the org sees under `skillId` per the visibility rule of `GET /skills/:id`
 * and the skill file routes.
 */
export async function resolveSkill(
  host: SkillsHost,
  orgId: string,
  skillId: string,
): Promise<ResolvedSkill> {
  const db = host.db;
  const link = await db
    .selectFrom("skills")
    .select("platform_skill_id")
    .where("id", "=", skillId)
    .where("org_id", "=", orgId)
    .where("scope", "=", "org")
    .where("deleted_at", "is", null)
    .where("platform_skill_id", "is not", null)
    .where("pinned_version", "is", null)
    .executeTakeFirst();
  if (link?.platform_skill_id) {
    // the org's own skill it promoted is its own (ruling P3-3): its stored version while that is
    // the platform's current one, else the platform's newer version under its id (ruling P3-4)
    const served = (await skillVersionsById(db, orgId, [skillId])).get(skillId);
    if (served?.origin !== "org") return resolvePlatformSkill(host, orgId, link.platform_skill_id);
    if (served.source.startsWith(PLATFORM_SOURCE)) {
      const platform = await resolvePlatformSkill(host, orgId, link.platform_skill_id);
      return {
        ...platform,
        summary: await promotedSummary(db, skillId, link.platform_skill_id),
      };
    }
  }
  const row = await summaryQuery(db)
    .where("s.id", "=", skillId)
    .where("s.org_id", "=", orgId)
    .where("s.scope", "=", "org")
    .where("s.deleted_at", "is", null)
    .executeTakeFirst();
  if (!row) return resolvePlatformSkill(host, orgId, skillId);
  const versions = await db
    .selectFrom("skill_versions")
    .select(["version", "manifest", "created_by", "created_at", "object_prefix"])
    .where("skill_id", "=", skillId)
    .orderBy("version", "desc")
    .execute();
  return { summary: summary(row), versions };
}

/**
 * Resolves a platform skill (phase 2): visible only while it is on in the org, else
 * `skill.not_found`. Versions carry snapshot sources in the `platform:` form.
 */
async function resolvePlatformSkill(
  host: SkillsHost,
  orgId: string,
  skillId: string,
): Promise<ResolvedSkill> {
  const db = host.db;
  const usable = (await skillVersionsById(db, orgId, [skillId])).get(skillId);
  if (usable?.origin !== "platform" || usable.platformSkillId !== skillId) throw notFound();
  const row = await platformSummaryQuery(db).where("p.id", "=", skillId).executeTakeFirst();
  if (!row) throw notFound();
  const versions = await db
    .selectFrom("platform_skill_versions")
    .select(["version", "manifest", "created_by", "created_at", "object_prefix"])
    .where("skill_id", "=", skillId)
    .orderBy("version", "desc")
    .execute();
  return {
    summary: platformSummary(row),
    versions: versions.map((v) => ({ ...v, object_prefix: platformSource(v.object_prefix) })),
  };
}

/**
 * Reads the `SKILL.md` body for a skill version (see {@link SkillDetail.body}); returns null on
 * any read or decode failure so detail views never fail.
 */
async function readSkillBody(
  host: SkillsHost,
  orgId: string,
  v: { manifest: SkillManifest; object_prefix: string },
): Promise<string | null> {
  const entry = v.manifest.files.find((f) => f.path === SKILL_ENTRY_FILE);
  if (!entry || entry.size > SKILL_BODY_MAX_BYTES) return null;
  try {
    const { store, prefix } = skillFileStore(host.storage, orgId, v.object_prefix);
    const got = await store.get(`${prefix}${SKILL_ENTRY_FILE}`);
    if (!got) return null;
    const text = new TextDecoder("utf-8", { fatal: true }).decode(
      await new Response(got.body).arrayBuffer(),
    );
    const parsed = parseSkillMd(text, { invocationKeys: false });
    return "errors" in parsed ? text : parsed.body;
  } catch {
    return null;
  }
}
