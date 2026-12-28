import { AGENT_TEMPLATE_LIMITS, isDisallowedSkillRef } from "@capybara-hq/plugin-sdk";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import {
  builtinSkillIds,
  builtinSkillPlugins,
  linkedCopyIds,
  type SkillVersionRow,
  skillIdsOf,
  skillVersionsById,
  usableSkillVersions,
} from "../../skills/usable.js";
import { canonicalDisabledSkills, type DisabledSkillRef } from "../definition.js";
import type { SaveAsOmission } from "./types.js";

function skillRefForRow(
  s: SkillVersionRow | undefined,
  isBuiltin: (row: { id: string; platformSkillId?: string }) => boolean,
  builtinPlugins: ReadonlySet<string>,
): string | null {
  if (s === undefined || isBuiltin(s)) return null;
  if (s.plugin !== null && builtinPlugins.has(s.plugin)) return null;
  return s.plugin === null ? s.name : `${s.plugin}:${s.name}`;
}

function resolvePluginDisallowedSkill(
  r: Extract<DisabledSkillRef, { kind: "plugin" }>,
  usable: readonly SkillVersionRow[],
  isBuiltin: (row: { id: string; platformSkillId?: string }) => boolean,
  push: (ref: string, id?: string) => void,
  omitted: SaveAsOmission[],
): void {
  if (r.skills === "all") {
    const ref = `${r.plugin}:*`;
    const ok = isDisallowedSkillRef(ref) && usable.some((s) => s.plugin === r.plugin);
    if (ok) push(ref);
    else omitted.push({ kind: "skill", name: ref, reason: "unavailable" });
    return;
  }
  for (const name of r.skills) {
    const ref = `${r.plugin}:${name}`;
    const s = usable.find((u) => u.plugin === r.plugin && u.name === name);
    const ok = isDisallowedSkillRef(ref) && s !== undefined && !isBuiltin(s);
    if (ok) push(ref);
    else omitted.push({ kind: "skill", name: ref, reason: "unavailable" });
  }
}

/**
 * An agent's `disabledSkills` as a template's `disallowedSkills` (skills default-on spec §6.2): a
 * plugin entry of `"all"` as `<plugin>:*` while the org has skills of that plugin, its names as
 * `<plugin>:<name>` while the org has that skill, a skill entry as the current name of the usable
 * skill it names (`<plugin>:<name>` for a plugin's skill). What no longer resolves, or is past the
 * template's limit, goes to `omitted`.
 */
async function disallowedSkillsOf(
  db: KernelSchemaDb,
  orgId: string,
  disabled: readonly DisabledSkillRef[],
  omitted: SaveAsOmission[],
): Promise<string[]> {
  const out: string[] = [];
  if (disabled.length === 0) return out;
  const usable = await usableSkillVersions(db, orgId);
  const linked = await linkedCopyIds(
    db,
    orgId,
    usable.flatMap((r) => (r.origin === "platform" ? [r.id] : [])),
  );
  // builtin plugins and skills are always on: never in an off-list (the agent save refuses them)
  const builtinPlugins = await builtinSkillPlugins(db);
  const builtinIds = new Set(await builtinSkillIds(db, orgId));
  const isBuiltin = (s: { id: string; platformSkillId?: string }) =>
    builtinIds.has(s.id) || (s.platformSkillId !== undefined && builtinIds.has(s.platformSkillId));
  const push = (ref: string, id?: string) => {
    if (out.includes(ref)) return;
    if (out.length >= AGENT_TEMPLATE_LIMITS.disallowedSkills) {
      omitted.push({ kind: "skill", name: ref, ...(id !== undefined && { id }), reason: "limit" });
      return;
    }
    out.push(ref);
  };
  for (const r of canonicalDisabledSkills(disabled)) {
    if (r.kind === "plugin") {
      if (!builtinPlugins.has(r.plugin)) {
        resolvePluginDisallowedSkill(r, usable, isBuiltin, push, omitted);
      }
      continue;
    }
    const s = usable.find((u) => skillIdsOf(u, linked).includes(r.skillId));
    const ref = skillRefForRow(s, isBuiltin, builtinPlugins);
    if (ref !== null && isDisallowedSkillRef(ref)) push(ref, r.skillId);
    else omitted.push({ kind: "skill", name: r.skillId, id: r.skillId, reason: "unavailable" });
  }
  return out;
}

/**
 * Resolves an agent's disabled skills, reports its own agent-scoped skills as omitted, and returns
 * a resolver for inline sub-agent skill ids.
 */
export async function resolveAgentSkills(
  db: KernelSchemaDb,
  orgId: string,
  agentId: string,
  disabledSkills: readonly DisabledSkillRef[],
  inlineSkillIds: readonly string[],
  omitted: SaveAsOmission[],
): Promise<{
  disallowedSkills: string[];
  skillName: (id: string) => string | null;
}> {
  const disallowedSkills = await disallowedSkillsOf(db, orgId, disabledSkills, omitted);
  const byId = await skillVersionsById(db, orgId, [...inlineSkillIds]);
  const ownSkills = await db
    .selectFrom("skills")
    .select(["id", "name", "agent_id", "deleted_at"])
    .where("org_id", "=", orgId)
    .where("scope", "=", "agent")
    .where((eb) => eb.or([eb("agent_id", "=", agentId), eb("id", "in", ["", ...inlineSkillIds])]))
    .orderBy("name")
    .orderBy("id")
    .execute();
  const agentSkillNames = new Map(ownSkills.map((r) => [r.id, r.name]));
  const reportedSkills = new Set<string>();
  const reportSkill = (id: string) => {
    if (reportedSkills.has(id)) return;
    reportedSkills.add(id);
    const own = agentSkillNames.get(id) ?? byId.get(id)?.name;
    omitted.push(
      own !== undefined
        ? { kind: "skill", name: own, id, reason: "agent_skill" }
        : { kind: "skill", name: id, id, reason: "unavailable" },
    );
  };
  const skillName = (id: string): string | null => {
    const s = byId.get(id);
    if (s && s.scope === "org") return s.name;
    reportSkill(id);
    return null;
  };
  // the agent's own live skills (on for it whatever `disabledSkills` say)
  for (const r of ownSkills) {
    if (r.agent_id === agentId && r.deleted_at === null) reportSkill(r.id);
  }
  return { disallowedSkills, skillName };
}
