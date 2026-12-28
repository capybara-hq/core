import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import { ApiError } from "../../errors.js";
import { platformSkillsOn } from "../usable.js";
import type { SkillConflict, SkillSource } from "./types.js";

function orgSkillSource(r: {
  catalog_item_id: string | null;
  catalog_version: string | null;
  item_name: string | null;
  platform_plugin: string | null;
}): SkillSource {
  if (r.catalog_item_id !== null) {
    return {
      kind: "plugin",
      name: r.item_name ?? r.catalog_item_id,
      version: r.catalog_version ?? "",
    };
  }
  if (r.platform_plugin !== null) {
    return { kind: "plugin", name: r.platform_plugin, version: "" };
  }
  return { kind: "org" };
}

/**
 * The skills named in `skillNames` an org would see twice if catalog item `itemId` brought its
 * skills (spec §9.2, Decision 8; rule 10 of the plugin scope spec): the org's own usable skills
 * (`catalog_item_id` null: uploaded or written by an agent; unlinked, or pinned copies of another
 * plugin's platform skill), org skills of other catalog items, and other plugins' platform skills
 * on in the org. A skill of the same item (an org copy of it, linked or not) is not a conflict;
 * an unpinned copy of another plugin's platform skill counts through that platform skill. In the
 * order of `skillNames`.
 */
export async function skillConflicts(
  db: KernelSchemaDb,
  orgId: string,
  itemId: string,
  skillNames: readonly string[],
): Promise<SkillConflict[]> {
  if (skillNames.length === 0) return [];
  const rows = await db
    .selectFrom("skills as s")
    .leftJoin("catalog_items as i", "i.id", "s.catalog_item_id")
    .leftJoin("platform_skills as p", "p.id", "s.platform_skill_id")
    .select([
      "s.name",
      "s.catalog_item_id",
      "s.catalog_version",
      "i.name as item_name",
      "p.catalog_item_id as platform_item_id",
      "p.plugin_name as platform_plugin",
    ])
    .where("s.org_id", "=", orgId)
    .where("s.scope", "=", "org")
    .where("s.deleted_at", "is", null)
    .where("s.name", "in", [...skillNames])
    .where((eb) =>
      eb.or([eb("s.platform_skill_id", "is", null), eb("s.pinned_version", "is not", null)]),
    )
    .where((eb) =>
      eb.or([eb("s.catalog_item_id", "is", null), eb("s.catalog_item_id", "<>", itemId)]),
    )
    .where((eb) =>
      eb.or([eb("p.catalog_item_id", "is", null), eb("p.catalog_item_id", "<>", itemId)]),
    )
    .execute();
  const byName = new Map<string, SkillSource>();
  for (const r of rows) {
    byName.set(r.name, orgSkillSource(r));
  }
  const platform = await db
    .selectFrom("platform_skills as p")
    .innerJoin("platform_skill_versions as v", (j) =>
      j.onRef("v.skill_id", "=", "p.id").onRef("v.version", "=", "p.current_version"),
    )
    .select(["p.id", "p.name", "p.plugin_name", "v.catalog_version"])
    .where("p.deleted_at", "is", null)
    .where("p.name", "in", [...skillNames])
    .where((eb) =>
      eb.or([eb("p.catalog_item_id", "is", null), eb("p.catalog_item_id", "<>", itemId)]),
    )
    .execute();
  const on = await platformSkillsOn(
    db,
    orgId,
    platform.map((p) => p.id),
  );
  for (const p of platform) {
    if (!on.has(p.id) || byName.has(p.name)) continue;
    byName.set(
      p.name,
      p.plugin_name !== null
        ? { kind: "plugin", name: p.plugin_name, version: p.catalog_version ?? "" }
        : { kind: "plugin", name: "platform", version: "" },
    );
  }
  const out: SkillConflict[] = [];
  for (const name of new Set(skillNames)) {
    const source = byName.get(name);
    if (source) out.push({ skill: name, source });
  }
  return out;
}

/**
 * 409 `plugin.skill_conflict` for a new org skill named like platform skills offered to the org
 * (rule 10): one detail per platform skill, its plugin as the source.
 */
export function platformNameTaken(
  name: string,
  offered: readonly { plugin: string | null }[],
): ApiError {
  const sources = offered.map((p) => ({
    skill: name,
    source: { kind: "plugin" as const, name: p.plugin ?? "platform", version: "" },
  }));
  const by = sources.map((s) => `plugin "${s.source.name}"`).join(", ");
  return new ApiError(
    "plugin.skill_conflict",
    `Skill "${name}" is offered to this organization by ${by}; skill names are unique in an organization. Rename your skill and upload it again.`,
    sources,
  );
}

/** One line of the conflict message (spec §9.2). */
export function skillConflictLine(c: SkillConflict): string {
  const source =
    c.source.kind === "org"
      ? "the org's own skill"
      : `plugin "${c.source.name}" ${c.source.version}`.trimEnd();
  return `Skill "${c.skill}" already exists in this org (source: ${source}). Remove or rename it, then install again.`;
}

/** 409 `plugin.skill_conflict`: one message line and one detail per conflicting skill. */
export function skillConflictError(conflicts: readonly SkillConflict[]): ApiError {
  return new ApiError(
    "plugin.skill_conflict",
    conflicts.map(skillConflictLine).join("\n"),
    conflicts.map((c) => ({ skill: c.skill, source: c.source })),
  );
}
