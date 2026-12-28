import type { DisabledSkillRef } from "../../agents/definition.js";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import { ApiError } from "../../errors.js";
import {
  agentOwnSkillIds,
  builtinSkillIds,
  builtinSkillPlugins,
  linkedCopyIds,
  skillIdsOf,
  type UsableSkill,
  usableSkills,
} from "../usable.js";

interface PendingCheck {
  i: number;
  r: DisabledSkillRef;
  names?: string[];
}

interface ValidationDetail {
  path: string;
  message: string;
}

interface DisabledCheckContext {
  usable: readonly UsableSkill[];
  linked: Map<string, string>;
  builtinPlugins: ReadonlySet<string>;
  builtinIds: ReadonlySet<string>;
  fixedIds: ReadonlySet<string>;
}

function collectPendingChecks(
  disabled: readonly DisabledSkillRef[],
  kept: readonly DisabledSkillRef[],
): PendingCheck[] {
  const keptPlugin = new Map<string, "all" | Set<string>>();
  const keptIds = new Set<string>();
  for (const r of kept) {
    if (r.kind === "skill") keptIds.add(r.skillId);
    else keptPlugin.set(r.plugin, r.skills === "all" ? "all" : new Set(r.skills));
  }
  const toCheck: PendingCheck[] = [];
  disabled.forEach((r, i) => {
    if (r.kind === "skill") {
      if (!keptIds.has(r.skillId)) toCheck.push({ i, r });
      return;
    }
    const k = keptPlugin.get(r.plugin);
    if (k === "all") return;
    if (k === undefined) {
      toCheck.push({ i, r });
      return;
    }
    // the plugin was turned off before: only the names added now are checked
    if (r.skills === "all") return;
    const added = r.skills.filter((n) => !k.has(n));
    if (added.length > 0) toCheck.push({ i, r, names: added });
  });
  return toCheck;
}

function checkDisabledSkillRef(
  path: string,
  r: Extract<DisabledSkillRef, { kind: "skill" }>,
  ctx: DisabledCheckContext,
): ValidationDetail | undefined {
  if (ctx.fixedIds.has(r.skillId)) {
    return {
      path,
      message: `Skill ${r.skillId} is this agent's own and cannot be turned off`,
    };
  }
  const skill = ctx.usable.find((u) => skillIdsOf(u, ctx.linked).includes(r.skillId));
  if (skill === undefined || skill.plugin !== null) {
    return {
      path,
      message: `Skill ${r.skillId} is not a skill of this organization without a plugin`,
    };
  }
  return undefined;
}

function checkDisabledPluginSkillName(
  path: string,
  plugin: string,
  name: string,
  ofPlugin: readonly UsableSkill[],
  ctx: DisabledCheckContext,
): ValidationDetail | undefined {
  const skill = ofPlugin.find((u) => u.name === name);
  if (skill === undefined) {
    return { path, message: `Plugin "${plugin}" has no skill "${name}"` };
  }
  const isBuiltin =
    ctx.builtinIds.has(skill.id) ||
    (skill.platformSkillId !== undefined && ctx.builtinIds.has(skill.platformSkillId));
  if (isBuiltin) {
    return { path, message: `Built-in skill "${name}" cannot be turned off` };
  }
  if (ctx.fixedIds.has(skill.id)) {
    return {
      path,
      message: `Skill "${name}" was shared by this agent and cannot be turned off`,
    };
  }
  return undefined;
}

function checkDisabledPluginRef(
  path: string,
  r: Extract<DisabledSkillRef, { kind: "plugin" }>,
  names: readonly string[] | undefined,
  ctx: DisabledCheckContext,
): ValidationDetail[] {
  if (ctx.builtinPlugins.has(r.plugin)) {
    return [
      {
        path,
        message: `The skills of built-in plugin "${r.plugin}" cannot be turned off`,
      },
    ];
  }
  const ofPlugin = ctx.usable.filter((u) => u.plugin === r.plugin);
  if (ofPlugin.length === 0) {
    return [{ path, message: `Plugin "${r.plugin}" has no skills in this organization` }];
  }
  if (r.skills === "all") return [];
  const details: ValidationDetail[] = [];
  for (const name of names ?? r.skills) {
    const detail = checkDisabledPluginSkillName(path, r.plugin, name, ofPlugin, ctx);
    if (detail !== undefined) details.push(detail);
  }
  return details;
}

/**
 * Checks `disabledSkills` of an agent definition in the caller's transaction (skills default-on
 * spec §4); throws 400 `validation_failed` with one detail per problem at `disabledSkills.<i>`:
 * - a plugin entry must name a plugin with at least one skill usable in the org, and each name must
 *   be a skill of it;
 * - a skill entry must name a usable org skill without a plugin;
 * - a builtin plugin, a builtin skill, the agent's own skill or an org skill it shared cannot be
 *   turned off.
 * What the current version already turns off (`kept`) is not checked again: a whole entry, or the
 * names a plugin entry kept, so a plugin switched off or uninstalled later never blocks other edits.
 */
export async function assertDisabledSkills(
  db: KernelSchemaDb,
  a: {
    orgId: string;
    /** Null when creating. */
    agentId: string | null;
    disabled: readonly DisabledSkillRef[];
    kept?: readonly DisabledSkillRef[];
  },
): Promise<void> {
  const toCheck = collectPendingChecks(a.disabled, a.kept ?? []);
  if (toCheck.length === 0) return;
  const usable = await usableSkills(db, a.orgId);
  const linked = await linkedCopyIds(
    db,
    a.orgId,
    usable.flatMap((u) => (u.origin === "platform" ? [u.id] : [])),
  );
  const builtinPlugins = await builtinSkillPlugins(db);
  const builtinIds = new Set(await builtinSkillIds(db, a.orgId));
  const { own, shared } =
    a.agentId === null
      ? { own: [], shared: [] }
      : await agentOwnSkillIds(db, { orgId: a.orgId, agentId: a.agentId });
  const ctx: DisabledCheckContext = {
    usable,
    linked,
    builtinPlugins,
    builtinIds,
    fixedIds: new Set([...own, ...shared]),
  };
  const details: ValidationDetail[] = [];
  for (const { i, r, names } of toCheck) {
    const path = `disabledSkills.${i}`;
    if (r.kind === "skill") {
      const detail = checkDisabledSkillRef(path, r, ctx);
      if (detail !== undefined) details.push(detail);
    } else {
      details.push(...checkDisabledPluginRef(path, r, names, ctx));
    }
  }
  if (details.length > 0) {
    throw new ApiError("validation_failed", "Invalid skill references", details);
  }
}
