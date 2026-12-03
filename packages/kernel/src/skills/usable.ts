// The skills an org can use (plugin scope phase 2, Task 3): its own skills plus the platform skills
// (rulings A2, C2) that are on in the org. Org copies linked to a platform skill (ruling B2) resolve
// to the platform skill's current version under their own id unless pinned; platform files are
// read from `deployment/` and their snapshot `source` is `platform:<object prefix>` (ruling D2).
// A copy linked to a platform skill its own org owns (promote on share, ruling P3-3) serves its own
// stored version while that is the platform skill's current one, and is listed instead of it.
// Like any linked copy it is served only while its platform skill is on in the org: a super admin
// disable of that platform row applies to the owner org too (platform governance, ruling P3-49).
import type { Logger, ObjectStore } from "@capybara-hq/plugin-sdk";
import { type DisabledSkillRef, skillDisabled } from "../agents/definition.js";
import { componentOn, platformBuiltin } from "../catalog/component-state.js";
import { orgUsable } from "../catalog/org-intent.js";
import type { KernelSchemaDb, SkillManifest, SourceFormat } from "../db/kernel-schema.js";

/** The `source` prefix of a platform skill version in a snapshot or an invocation record. */
export const PLATFORM_SOURCE = "platform:";

/** The snapshot `source` of a platform skill version stored at `prefix` (in `deployment/`). */
export const platformSource = (prefix: string): string => `${PLATFORM_SOURCE}${prefix}`;

/**
 * Where the files of a skill version with snapshot `source` live: `deployment/` for a platform
 * version (`platform:<prefix>`), else the org's `kernel/<orgId>/`; `prefix` is the key prefix in
 * that store.
 */
export function skillFileStore(
  storage: { kernel(orgId: string): ObjectStore; deployment(): ObjectStore },
  orgId: string,
  source: string,
): { store: ObjectStore; prefix: string } {
  return source.startsWith(PLATFORM_SOURCE)
    ? { store: storage.deployment(), prefix: source.slice(PLATFORM_SOURCE.length) }
    : { store: storage.kernel(orgId), prefix: source };
}

/** A skill the org can use: one of its own, or a platform skill that is on in the org. */
export interface UsableSkill {
  id: string;
  name: string;
  description: string;
  version: number;
  /** The object prefix of the version (`platform:<prefix>` for a platform version). */
  source: string;
  /** The plugin it came from (a platform skill's plugin, an org skill's provenance). */
  plugin: string | null;
  origin: "org" | "platform";
  /** The platform skill whose content this is (a platform skill, or a linked org copy). */
  platformSkillId?: string;
}

/**
 * A resolver's logger: name clashes are warnings; `debug` (the kernel logger has it) takes the ones
 * nobody chose (a builtin skill no agent selected, shadowed for every resolution).
 */
type ResolveLog = Pick<Logger, "warn"> & {
  debug?: (msg: string, fields?: Record<string, unknown>) => void;
};

/** A usable or selected skill with what the resolvers need beyond {@link UsableSkill}. */
export interface SkillVersionRow extends UsableSkill {
  /** `agent`: an agent's own skill (never in the org library). Platform skills are `org`. */
  scope: "org" | "agent";
  agentId: string | null;
  manifest: SkillManifest;
  format: SourceFormat;
}

const byNameThenId = (a: UsableSkill, b: UsableSkill): number =>
  a.name < b.name ? -1 : a.name > b.name ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;

/** The live platform skill rows on in the org (`ids`: only those), before any name clash. */
async function platformRowsOn(
  db: KernelSchemaDb,
  orgId: string,
  ids: readonly string[] | undefined,
) {
  if (ids !== undefined && ids.length === 0) return [];
  let q = db
    .selectFrom("platform_skills as p")
    .innerJoin("platform_skill_versions as v", (j) =>
      j.onRef("v.skill_id", "=", "p.id").onRef("v.version", "=", "p.current_version"),
    )
    .leftJoin("catalog_items as c", (j) =>
      j.onRef("c.id", "=", "p.catalog_item_id").on("c.deleted_at", "is", null),
    )
    .select((eb) => [
      "p.id",
      "p.name",
      "p.plugin_name",
      "p.catalog_item_id",
      "p.current_version",
      "p.scope_mode",
      "p.scope",
      "v.manifest",
      "v.object_prefix",
      "v.source_format",
      "c.id as item_id",
      "c.disabled as item_disabled",
      "c.builtin as item_builtin",
      "c.owner_org_id as item_owner",
      "p.owner_org_id",
      "p.shareable",
      orgUsable(db, orgId, eb.ref("p.catalog_item_id")).as("plugin_usable"),
      eb
        .or([
          eb.exists(
            eb
              .selectFrom("catalog_item_org_switches as ps")
              .select("ps.item_id")
              .whereRef("ps.item_id", "=", "p.catalog_item_id")
              .where("ps.org_id", "=", orgId)
              .where("ps.enabled", "=", true),
          ),
          eb.and([
            eb("c.scope", "=", "named"),
            eb.exists(
              eb
                .selectFrom("catalog_item_scope_orgs as pl")
                .select("pl.item_id")
                .whereRef("pl.item_id", "=", "p.catalog_item_id")
                .where("pl.org_id", "=", orgId),
            ),
          ]),
        ])
        .as("plugin_associated"),
      eb
        .exists(
          eb
            .selectFrom("component_scope_orgs as l")
            .select("l.org_id")
            .where("l.kind", "=", "skill")
            .whereRef("l.component_id", "=", "p.id")
            .where("l.org_id", "=", orgId),
        )
        .as("listed"),
      eb
        .selectFrom("component_org_switches as w")
        .select("w.enabled")
        .where("w.kind", "=", "skill")
        .whereRef("w.component_id", "=", "p.id")
        .where("w.org_id", "=", orgId)
        .as("switch"),
    ])
    .where("p.deleted_at", "is", null)
    .where("p.disabled", "=", false);
  if (ids !== undefined) q = q.where("p.id", "in", [...ids]);
  // A foreign skill stays available after unsharing only through an explicit association.
  // The parent plugin's implicit defaults cannot grant access to another org's skill.
  const gate = (r: {
    owner_org_id: string | null;
    shareable: boolean;
    listed: unknown;
    plugin_usable: boolean;
    plugin_associated: boolean | null;
    switch: boolean | null;
  }) =>
    r.owner_org_id === null ||
    r.owner_org_id === orgId ||
    r.shareable ||
    Boolean(r.listed) ||
    (r.plugin_usable && r.plugin_associated === true) ||
    r.switch === true;
  // the predicate of component scope (catalog/component-state.ts); `disabled` is filtered above
  return (await q.execute()).filter(
    (r) =>
      gate(r) &&
      componentOn(
        { scopeMode: r.scope_mode, scope: r.scope, disabled: false, itemId: r.catalog_item_id },
        r.catalog_item_id === null
          ? null
          : {
              live: r.item_id !== null,
              disabled: r.item_disabled === true,
              builtin: platformBuiltin({ builtin: r.item_builtin, owner_org_id: r.item_owner }),
              // the plugin's own scope and list do not decide whether a component is on
              scope: "optional",
              listed: false,
              usable: r.plugin_usable,
            },
        Boolean(r.listed),
        r.switch ?? null,
      ),
  );
}

/**
 * The ids among `ids` of the platform skills on in the org (see {@link platformOn}), whatever the
 * org's own skills are named: a skill of the org with the same name would clash with them.
 */
export async function platformSkillsOn(
  db: KernelSchemaDb,
  orgId: string,
  ids: readonly string[],
): Promise<Set<string>> {
  return new Set((await platformRowsOn(db, orgId, ids)).map((r) => r.id));
}

/**
 * The ids among `ids` (platform skills that org copies are pinned to) whose pinned copies the org
 * may use (ruling P2-18): the platform skill is on in the org ({@link platformSkillsOn}), or it was
 * removed by a plugin update (soft-deleted, ruling P2-7: a pinned copy then keeps its own version
 * as the org's).
 */
export async function pinnedSkillLinksServed(
  db: KernelSchemaDb,
  orgId: string,
  ids: readonly string[],
): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const removed = await db
    .selectFrom("platform_skills")
    .select("id")
    .where("id", "in", [...ids])
    .where("deleted_at", "is not", null)
    .execute();
  return new Set([...(await platformSkillsOn(db, orgId, ids)), ...removed.map((r) => r.id)]);
}

/**
 * The platform skills on in the org (`ids`: only those), minus the ones whose name an org skill of
 * its own already uses (rule 10: the org's wins; logged unless that skill is a copy of the same
 * component: linked to it, or carrying the same plugin's provenance before the migration linked
 * it). On in the org:
 * - never when the skill or its plugin is disabled (or its plugin is deleted);
 * - `follow`: its plugin is on in the org (a live install, or builtin) and no component switch of
 *   the org says off;
 * - `own`: `wantedOn` over the skill's own scope, the org's list membership and its switch.
 * One query for the skills with their plugin and org state, one for the org's names.
 */
async function platformOn(
  db: KernelSchemaDb,
  orgId: string,
  ids: readonly string[] | undefined,
  log?: ResolveLog,
  /** Ids nobody selected (builtin skills): their shadowing is logged at `debug`. */
  quiet: ReadonlySet<string> = new Set(),
): Promise<SkillVersionRow[]> {
  const rows = await platformRowsOn(db, orgId, ids);
  if (rows.length === 0) return [];
  const own = await db
    .selectFrom("skills")
    .select(["id", "name", "platform_skill_id", "catalog_item_id"])
    .where("org_id", "=", orgId)
    .where("scope", "=", "org")
    .where("deleted_at", "is", null)
    .where((eb) =>
      eb.or([eb("platform_skill_id", "is", null), eb("pinned_version", "is not", null)]),
    )
    .where("name", "in", [...new Set(rows.map((r) => r.name))])
    .execute();
  const ownByName = new Map(own.map((r) => [r.name, r]));
  const out: SkillVersionRow[] = [];
  const taken = new Map<string, string>();
  rows.sort((a, b) =>
    (a.plugin_name ?? "") < (b.plugin_name ?? "")
      ? -1
      : (a.plugin_name ?? "") > (b.plugin_name ?? "")
        ? 1
        : a.id < b.id
          ? -1
          : 1,
  );
  for (const r of rows) {
    const o = ownByName.get(r.name);
    if (o) {
      const sameComponent =
        o.platform_skill_id === r.id ||
        (o.catalog_item_id !== null && o.catalog_item_id === r.catalog_item_id);
      if (!sameComponent) {
        const fields = { orgId, name: r.name, platformSkillId: r.id, skillId: o.id };
        const msg = "platform skill shadowed by an org skill of the same name";
        if (quiet.has(r.id)) log?.debug?.(msg, fields);
        else log?.warn(msg, fields);
      }
      continue;
    }
    const first = taken.get(r.name);
    if (first !== undefined) {
      log?.warn("platform skills share a name in one org", {
        orgId,
        name: r.name,
        kept: first,
        dropped: r.id,
      });
      continue;
    }
    taken.set(r.name, r.id);
    out.push({
      id: r.id,
      name: r.name,
      description: r.manifest.description,
      version: r.current_version,
      source: platformSource(r.object_prefix),
      plugin: r.plugin_name,
      origin: "platform",
      platformSkillId: r.id,
      scope: "org",
      agentId: null,
      manifest: r.manifest,
      format: r.source_format,
    });
  }
  return out;
}

/**
 * The org's live skills by id (`ids`; ids that are no usable skill are missing from the map): an
 * agent's own skill or an org skill with its current version; an org copy linked to a platform
 * skill without a pin (ruling B2) as that platform skill's current version under the copy's id,
 * while the platform skill is on in the org; a pinned copy as its own version, while its platform
 * skill is on in the org (ruling P2-18); a platform skill id while it is on in the org.
 */
export async function skillVersionsById(
  db: KernelSchemaDb,
  orgId: string,
  ids: readonly string[],
  log?: ResolveLog,
  /** Ids nobody selected (builtin skills): a name clash of theirs is logged at `debug`. */
  quiet: ReadonlySet<string> = new Set(),
): Promise<Map<string, SkillVersionRow>> {
  const unique = [...new Set(ids)];
  const out = new Map<string, SkillVersionRow>();
  if (unique.length === 0) return out;
  const rows = await db
    .selectFrom("skills as s")
    .innerJoin("skill_versions as v", (j) =>
      j.onRef("v.skill_id", "=", "s.id").onRef("v.version", "=", "s.current_version"),
    )
    .leftJoin("catalog_items as c", "c.id", "s.catalog_item_id")
    .select([
      "s.id",
      "s.scope",
      "s.agent_id",
      "s.name",
      "s.current_version",
      "s.platform_skill_id",
      "s.pinned_version",
      "v.manifest",
      "v.object_prefix",
      "v.source_format",
      "c.name as item_name",
    ])
    .where("s.org_id", "=", orgId)
    .where("s.deleted_at", "is", null)
    .where("s.id", "in", unique)
    .execute();
  const linked = rows.filter(
    (r) => r.scope === "org" && r.platform_skill_id !== null && r.pinned_version === null,
  );
  const pinned = rows.filter(
    (r) => r.scope === "org" && r.platform_skill_id !== null && r.pinned_version !== null,
  );
  const known = new Set(rows.map((r) => r.id));
  const platformIds = [
    ...new Set([
      ...unique.filter((id) => !known.has(id)),
      ...linked.map((r) => r.platform_skill_id as string),
    ]),
  ];
  const platform = new Map(
    (await platformOn(db, orgId, platformIds, log, quiet)).map((p) => [p.id, p]),
  );
  const owned = await ownedPlatformIds(
    db,
    orgId,
    linked.map((r) => r.platform_skill_id as string),
  );
  // ruling P2-18: a pinned copy serves its own version while its platform skill is on in the org
  const pinnedOn = await pinnedSkillLinksServed(
    db,
    orgId,
    pinned.map((r) => r.platform_skill_id as string),
  );
  for (const r of rows) {
    if (linked.includes(r)) {
      const p = platform.get(r.platform_skill_id as string);
      if (!p) continue;
      if (!owned.has(p.id)) {
        out.set(r.id, { ...p, id: r.id });
        continue;
      }
      // the org's own skill, promoted (ruling P3-3): promotion copied its current version to the
      // platform under the same number, so while that is still the platform's current version it
      // serves its own stored version (its snapshot source stays); a newer platform version (the
      // owner's later upload, ruling P3-4) serves under its id. Either way it is the org's own.
      if (r.current_version !== p.version) {
        out.set(r.id, { ...p, id: r.id, origin: "org", plugin: r.item_name });
        continue;
      }
    }
    if (pinned.includes(r) && !pinnedOn.has(r.platform_skill_id as string)) continue;
    out.set(r.id, {
      id: r.id,
      name: r.name,
      description: r.manifest.description,
      version: r.current_version,
      source: r.object_prefix,
      plugin: r.item_name,
      origin: "org",
      ...(r.platform_skill_id !== null && { platformSkillId: r.platform_skill_id }),
      scope: r.scope,
      agentId: r.agent_id,
      manifest: r.manifest,
      format: r.source_format,
    });
  }
  for (const id of unique) {
    const p = platform.get(id);
    if (p && !known.has(id)) out.set(id, p);
  }
  return out;
}

/**
 * The ids among `platformIds` of the live platform skills owned by `orgId` (promoted from its own
 * skills, ruling P3-3).
 */
async function ownedPlatformIds(
  db: KernelSchemaDb,
  orgId: string,
  platformIds: readonly string[],
): Promise<Set<string>> {
  if (platformIds.length === 0) return new Set();
  const rows = await db
    .selectFrom("platform_skills")
    .select("id")
    .where("id", "in", [...new Set(platformIds)])
    .where("owner_org_id", "=", orgId)
    .where("deleted_at", "is", null)
    .execute();
  return new Set(rows.map((r) => r.id));
}

/**
 * The skill ids no agent can turn off (skill authoring spec §5.7, skills default-on spec §3): the
 * live platform skills of the platform's builtin plugins (`catalog_items.builtin`, platform-owned),
 * plus the org's pinned copies of them (a pinned copy shadows its platform skill by name, ruling
 * P2-18). Whether each is on in the org (a component switch, the deployment's disable) is left to
 * the resolvers.
 */
export async function builtinSkillIds(db: KernelSchemaDb, orgId: string): Promise<string[]> {
  const platform = await db
    .selectFrom("platform_skills as p")
    .innerJoin("catalog_items as c", "c.id", "p.catalog_item_id")
    .select("p.id")
    .where("c.builtin", "=", true)
    .where("c.owner_org_id", "is", null)
    .where("c.deleted_at", "is", null)
    .where("p.owner_org_id", "is", null)
    .where("p.deleted_at", "is", null)
    .where("p.disabled", "=", false)
    .execute();
  if (platform.length === 0) return [];
  const ids = platform.map((r) => r.id);
  const pinnedCopies = await db
    .selectFrom("skills")
    .select("id")
    .where("org_id", "=", orgId)
    .where("scope", "=", "org")
    .where("deleted_at", "is", null)
    .where("pinned_version", "is not", null)
    .where("platform_skill_id", "in", ids)
    .execute();
  return [...ids, ...pinnedCopies.map((r) => r.id)];
}

/**
 * The names of the platform's builtin plugins (`catalog_items.builtin`, platform-owned, live): their
 * skills are always on, and an agent cannot turn them off (skills default-on spec §3).
 */
export async function builtinSkillPlugins(db: KernelSchemaDb): Promise<Set<string>> {
  const rows = await db
    .selectFrom("catalog_items")
    .select("name")
    .where("builtin", "=", true)
    .where("owner_org_id", "is", null)
    .where("deleted_at", "is", null)
    .execute();
  return new Set(rows.map((r) => r.name));
}

/** Whether the effective library has a skill besides those shipped by builtin plugins. */
export async function hasNonBuiltinSkill(db: KernelSchemaDb, orgId: string): Promise<boolean> {
  // A standalone skill and a pinned copy whose source was removed both serve their own version.
  const own = await db
    .selectFrom("skills as s")
    .innerJoin("skill_versions as v", (j) =>
      j.onRef("v.skill_id", "=", "s.id").onRef("v.version", "=", "s.current_version"),
    )
    .select("s.id")
    .where("s.org_id", "=", orgId)
    .where("s.scope", "=", "org")
    .where("s.deleted_at", "is", null)
    .where((eb) =>
      eb.or([
        eb("s.platform_skill_id", "is", null),
        eb.and([
          eb("s.pinned_version", "is not", null),
          eb.exists(
            eb
              .selectFrom("platform_skills as removed")
              .select("removed.id")
              .whereRef("removed.id", "=", "s.platform_skill_id")
              .where("removed.deleted_at", "is not", null),
          ),
        ]),
      ]),
    )
    .limit(1)
    .executeTakeFirst();
  if (own) return true;

  // Skip resolving the library when it has no candidate besides live builtin components.
  const candidate = await db
    .selectFrom("platform_skills as p")
    .leftJoin("catalog_items as c", "c.id", "p.catalog_item_id")
    .select("p.id")
    .where("p.deleted_at", "is", null)
    .where("p.disabled", "=", false)
    .where((eb) =>
      eb.or([
        eb("p.catalog_item_id", "is", null),
        eb.and([
          eb("c.deleted_at", "is", null),
          eb("c.disabled", "=", false),
          eb.or([
            eb("c.builtin", "=", false),
            eb("c.owner_org_id", "is not", null),
            eb("p.owner_org_id", "is not", null),
          ]),
        ]),
      ]),
    )
    .limit(1)
    .executeTakeFirst();
  if (!candidate) return false;

  // Scope, switches, name clashes, pins and promotions are resolved as in the org's library.
  const [skills, builtin] = await Promise.all([
    usableSkills(db, orgId),
    builtinSkillIds(db, orgId),
  ]);
  const ids = new Set(builtin);
  return skills.some((skill) => !ids.has(skill.id));
}

/**
 * The ids of the skills an agent always has, whatever its `disabledSkills` say: its own skills
 * (`scope = 'agent'`) and the org skills it shared (`origin_agent_id`: the agent keeps a shared
 * skill without a definition entry).
 */
export async function agentOwnSkillIds(
  db: KernelSchemaDb,
  a: { orgId: string; agentId: string },
): Promise<{ own: string[]; shared: string[] }> {
  const rows = await db
    .selectFrom("skills")
    .select(["id", "scope"])
    .where("org_id", "=", a.orgId)
    .where("deleted_at", "is", null)
    .where((eb) =>
      eb.or([
        eb.and([eb("scope", "=", "agent"), eb("agent_id", "=", a.agentId)]),
        eb.and([eb("scope", "=", "org"), eb("origin_agent_id", "=", a.agentId)]),
      ]),
    )
    .execute();
  return {
    own: rows.filter((r) => r.scope === "agent").map((r) => r.id),
    shared: rows.filter((r) => r.scope === "org").map((r) => r.id),
  };
}

/**
 * The org's copies linked to the platform skills `platformIds` without a pin (ruling B2), by
 * platform skill id (the first by id when there are several): such a copy keeps its own id in an
 * agent's catalog, as when it was selected, so the snapshot does not change when a copy gets
 * linked.
 */
export async function linkedCopyIds(
  db: KernelSchemaDb,
  orgId: string,
  platformIds: readonly string[],
): Promise<Map<string, string>> {
  const linked = new Map<string, string>();
  if (platformIds.length === 0) return linked;
  const copies = await db
    .selectFrom("skills")
    .select(["id", "platform_skill_id"])
    .where("org_id", "=", orgId)
    .where("scope", "=", "org")
    .where("deleted_at", "is", null)
    .where("pinned_version", "is", null)
    .where("platform_skill_id", "in", [...platformIds])
    .orderBy("id")
    .execute();
  for (const c of copies) {
    const pid = c.platform_skill_id as string;
    if (!linked.has(pid)) linked.set(pid, c.id);
  }
  return linked;
}

/**
 * The ids a disabled skill entry may name for `r`: its own, the platform skill it serves and the
 * org's linked copy listed under it (`linked`, from {@link linkedCopyIds}).
 */
export function skillIdsOf(r: UsableSkill, linked: ReadonlyMap<string, string>): string[] {
  const ids = new Set([r.id]);
  if (r.platformSkillId !== undefined) ids.add(r.platformSkillId);
  const copy = linked.get(r.id);
  if (copy !== undefined) ids.add(copy);
  return [...ids];
}

/**
 * The skills an agent has (skills default-on spec §3), sorted by id: its own skills, the org
 * skills it shared, and every skill on in the org ({@link usableSkillVersions}) minus what
 * `disabledSkills` turns off. A plugin entry matches a skill's `plugin` and name, a skill entry its
 * id (or the platform skill a copy serves). The skills of builtin plugins, the agent's own and its
 * shared ones are never turned off. Not deduplicated by name (`resolveSkills` ranks).
 */
export async function agentSkills(
  db: KernelSchemaDb,
  a: { orgId: string; agentId: string; disabledSkills: readonly DisabledSkillRef[] },
  log?: ResolveLog,
): Promise<SkillVersionRow[]> {
  const { own, shared } = await agentOwnSkillIds(db, a);
  const always = await skillVersionsById(db, a.orgId, [...own, ...shared], log);
  const out = new Map<string, SkillVersionRow>();
  for (const r of always.values()) {
    if (r.scope === "agent" ? r.agentId === a.agentId : true) out.set(r.id, r);
  }
  const usable = await usableSkillVersions(db, a.orgId, log);
  // a linked copy keeps its own id in the catalog (see linkedCopyIds)
  const linked = await linkedCopyIds(
    db,
    a.orgId,
    usable.flatMap((r) => (r.origin === "platform" ? [r.id] : [])),
  );
  const builtin = a.disabledSkills.length === 0 ? new Set<string>() : await builtinSkillPlugins(db);
  const builtinIds =
    a.disabledSkills.length === 0 ? new Set<string>() : new Set(await builtinSkillIds(db, a.orgId));
  for (const r of usable) {
    if (out.has(r.id)) continue;
    const ids = skillIdsOf(r, linked);
    const fixed =
      (r.plugin !== null && builtin.has(r.plugin) && r.origin === "platform") ||
      ids.some((id) => builtinIds.has(id));
    if (!fixed && skillDisabled(a.disabledSkills, { plugin: r.plugin, name: r.name, ids })) {
      continue;
    }
    const copy = linked.get(r.id);
    if (copy === undefined) out.set(r.id, r);
    else if (!out.has(copy)) out.set(copy, { ...r, id: copy });
  }
  return [...out.values()].sort((x, y) => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0));
}

/**
 * The org's usable skills, sorted by name: its own live org skills (`scope = 'org'`, unlinked, or
 * pinned while their platform skill is on in the org, ruling P2-18) and the platform skills on in
 * the org (see {@link platformOn}). An org copy linked
 * without a pin is not listed: its platform skill is; except the org's own skill it promoted
 * (ruling P3-3), listed once under its own id instead of the platform skill.
 * `log` receives the name-clash warnings.
 */
export async function usableSkills(
  db: KernelSchemaDb,
  orgId: string,
  log?: Pick<Logger, "warn">,
): Promise<UsableSkill[]> {
  return (await usableSkillVersions(db, orgId, log)).map(
    ({ scope: _s, agentId: _a, manifest: _m, format: _f, ...u }) => u,
  );
}

/** {@link usableSkills} with each skill's manifest and format. */
export async function usableSkillVersions(
  db: KernelSchemaDb,
  orgId: string,
  log?: Pick<Logger, "warn">,
): Promise<SkillVersionRow[]> {
  const own = await db
    .selectFrom("skills as s")
    .innerJoin("skill_versions as v", (j) =>
      j.onRef("v.skill_id", "=", "s.id").onRef("v.version", "=", "s.current_version"),
    )
    .leftJoin("catalog_items as c", "c.id", "s.catalog_item_id")
    .select([
      "s.id",
      "s.name",
      "s.current_version",
      "s.platform_skill_id",
      "v.manifest",
      "v.object_prefix",
      "v.source_format",
      "c.name as item_name",
    ])
    .where("s.org_id", "=", orgId)
    .where("s.scope", "=", "org")
    .where("s.deleted_at", "is", null)
    .where((eb) =>
      eb.or([eb("s.platform_skill_id", "is", null), eb("s.pinned_version", "is not", null)]),
    )
    .execute();
  // ruling P2-18: a pinned copy follows its platform skill's availability (the pin fixes the
  // version only)
  const pinnedOn = await pinnedSkillLinksServed(db, orgId, [
    ...new Set(own.flatMap((r) => (r.platform_skill_id === null ? [] : [r.platform_skill_id]))),
  ]);
  const rows: SkillVersionRow[] = own
    .filter((r) => r.platform_skill_id === null || pinnedOn.has(r.platform_skill_id))
    .map((r) => ({
      id: r.id,
      name: r.name,
      description: r.manifest.description,
      version: r.current_version,
      source: r.object_prefix,
      plugin: r.item_name,
      origin: "org",
      ...(r.platform_skill_id !== null && { platformSkillId: r.platform_skill_id }),
      scope: "org",
      agentId: null,
      manifest: r.manifest,
      format: r.source_format,
    }));
  // the org's own skills it promoted: under their own ids, instead of their platform skills
  const promoted = await db
    .selectFrom("skills as s")
    .innerJoin("platform_skills as p", "p.id", "s.platform_skill_id")
    .select(["s.id", "s.platform_skill_id"])
    .where("s.org_id", "=", orgId)
    .where("s.scope", "=", "org")
    .where("s.deleted_at", "is", null)
    .where("s.pinned_version", "is", null)
    .where("p.owner_org_id", "=", orgId)
    .where("p.deleted_at", "is", null)
    .execute();
  const promotedTo = new Set(promoted.map((r) => r.platform_skill_id as string));
  if (promoted.length > 0) {
    const served = await skillVersionsById(
      db,
      orgId,
      promoted.map((r) => r.id),
      log,
    );
    rows.push(...served.values());
  }
  rows.push(...(await platformOn(db, orgId, undefined, log)).filter((p) => !promotedTo.has(p.id)));
  return rows.sort(byNameThenId);
}
