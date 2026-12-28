import { loadTemplates, readOwnTemplate } from "../../agents/templates.js";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import { asPlatform } from "../../infra/database/org-scope.js";
import { notOwnedError } from "../component-promotion.js";
import {
  agentsUsing,
  COMPONENT_KINDS,
  type ComponentRow,
  componentOn,
  listedIn,
  loadComponents,
  loadScopeState,
  pluginFactsOf,
  switchOf,
} from "../component-state.js";
import { type OwnedRef, orgsUsing } from "../ownership.js";
import {
  componentNotFound,
  notFound,
  type OwnedComponentRow,
  type OwnedDeletePreview,
  type OwnedRow,
  type OwnedSkillDeletePreview,
  previewHashOf,
  skillNotFound,
  TABLE_OF,
  UUID_RE,
} from "./types.js";

/** The org's own live plugin (`forUpdate`: row locked); another org's or a platform one -> 404. */
export async function readOwnedRow(
  db: KernelSchemaDb,
  orgId: string,
  itemId: string,
  forUpdate: boolean,
): Promise<OwnedRow> {
  if (!UUID_RE.test(itemId)) throw notFound();
  let q = db
    .selectFrom("catalog_items")
    .select(["id", "name", "owner_org_id", "shareable", "scope"])
    .where("id", "=", itemId)
    .where("deleted_at", "is", null);
  if (forUpdate) q = q.forUpdate();
  const row = await q.executeTakeFirst();
  if (!row || row.owner_org_id !== orgId) throw notFound();
  return row;
}

/**
 * The org-scope skill `skillId` of the org (`forUpdate`: row locked), with the platform row it
 * promoted (`link`; a copy of another owner's platform skill has none here). Missing -> 404.
 */
export async function readOrgSkill(
  db: KernelSchemaDb,
  orgId: string,
  skillId: string,
  forUpdate: boolean,
): Promise<OwnedComponentRow> {
  let q = db
    .selectFrom("skills as s")
    .leftJoin("platform_skills as p", "p.id", "s.platform_skill_id")
    .select(["s.id", "s.name", "s.platform_skill_id", "s.pinned_version", "p.owner_org_id"])
    .where("s.id", "=", skillId)
    .where("s.org_id", "=", orgId)
    .where("s.scope", "=", "org")
    .where("s.deleted_at", "is", null);
  if (forUpdate) q = q.forUpdate("s");
  const r = await q.executeTakeFirst();
  if (!r) throw skillNotFound();
  const promoted =
    r.platform_skill_id !== null && r.pinned_version === null && r.owner_org_id === orgId;
  return { id: r.id, name: r.name, link: promoted ? r.platform_skill_id : null };
}

/**
 * The org's own skill or agent template `id` (ruling P3-6), locked with `forUpdate`: missing
 * (or another org's) -> 404; an agent's own skill, or a copy linked to a platform item another
 * owner has (or pinned to one) -> 409 `catalog.not_owned`. `link`: the platform row it promoted.
 */
export async function readOwnedComponent(
  db: KernelSchemaDb,
  orgId: string,
  kind: "skill" | "agent_template",
  id: string,
  forUpdate: boolean,
): Promise<OwnedComponentRow> {
  if (kind === "agent_template") {
    // the one predicate of the template routes (rulings P3-6, P4-13)
    const t = await readOwnTemplate(db, orgId, id, forUpdate);
    if (t === undefined) {
      // a template the org uses but has no row of (another owner's platform template)
      const used = (await loadTemplates(db, orgId, [id])).get(id);
      if (used) throw notOwnedError(used.name);
      throw componentNotFound();
    }
    if (!("link" in t)) throw notOwnedError(t.name);
    return { id: t.id, name: t.name, link: t.link };
  }
  let q = db
    .selectFrom("skills as s")
    .leftJoin("platform_skills as p", "p.id", "s.platform_skill_id")
    .select([
      "s.id",
      "s.name",
      "s.scope",
      "s.platform_skill_id as link",
      "s.pinned_version",
      "s.catalog_item_id",
      "p.owner_org_id",
    ])
    .where("s.id", "=", id)
    .where("s.org_id", "=", orgId)
    .where("s.deleted_at", "is", null);
  if (forUpdate) q = q.forUpdate("s");
  const r = await q.executeTakeFirst();
  if (!r) throw skillNotFound();
  if (r.scope !== "org") throw notOwnedError(`Skill ${r.name} belongs to an agent and`);
  // only content the org created itself (ruling P3-46): no plugin provenance
  if (r.catalog_item_id !== null) throw notOwnedError(r.name);
  if (r.link === null) return { id: r.id, name: r.name, link: null };
  if (r.pinned_version !== null || r.owner_org_id !== orgId) throw notOwnedError(r.name);
  return { id: r.id, name: r.name, link: r.link };
}

/** The other live orgs the item is on in (P3-18, {@link orgsUsing}), by name. */
export async function findUsedByOthers(
  db: KernelSchemaDb,
  ref: OwnedRef,
): Promise<{ id: string; name: string }[]> {
  const row =
    ref.kind === "plugin"
      ? await db
          .selectFrom("catalog_items")
          .select("owner_org_id")
          .where("id", "=", ref.id)
          .where("deleted_at", "is", null)
          .executeTakeFirst()
      : await db
          .selectFrom(TABLE_OF[ref.kind] as "platform_skills")
          .select("owner_org_id")
          .where("id", "=", ref.id)
          .where("deleted_at", "is", null)
          .executeTakeFirst();
  if (!row) return [];
  return orgsUsing(db, ref, { except: row.owner_org_id });
}

/** Computes the delete preview of an org's own plugin. */
export async function computePluginDeletePreview(
  db: KernelSchemaDb,
  orgId: string,
  item: OwnedRow,
): Promise<OwnedDeletePreview> {
  const ref: OwnedRef = { kind: "plugin", id: item.id };
  const orgs = await orgsUsing(db, ref, { except: orgId });
  const agents = new Map<string, string>();
  for (const kind of COMPONENT_KINDS) {
    const ids = (await loadComponents(db, kind, { itemId: item.id })).map((c) => c.id);
    for (const a of await agentsUsing(db, orgId, kind, ids)) agents.set(a.id, a.name);
  }
  const p = {
    outcome: orgs.length > 0 ? ("transferred" as const) : ("removed" as const),
    orgs,
    agents: [...agents]
      .map(([id, name]) => ({ id, name }))
      .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id)),
  };
  return { ...p, previewHash: previewHashOf(p) };
}

/** Computes the delete preview of an org's skill or agent template. */
export async function computeComponentDeletePreview(
  db: KernelSchemaDb,
  orgId: string,
  kind: "skill" | "agent_template",
  row: OwnedComponentRow,
): Promise<OwnedSkillDeletePreview> {
  const orgs =
    row.link === null ? [] : await orgsUsing(db, { kind, id: row.link }, { except: orgId });
  const agents = await agentsUsing(db, orgId, kind, [row.link ?? row.id]);
  return {
    outcome: orgs.length > 0 ? "transferred" : "removed",
    orgs,
    agents: agents
      .map((a) => ({ id: a.id, name: a.name }))
      .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id)),
  };
}

/** The live orgs other than `except` where component `c` is on now ({@link componentOn}). */
export async function findComponentOrgsOn(
  db: KernelSchemaDb,
  c: ComponentRow,
  except: string,
): Promise<string[]> {
  const st = await asPlatform("read the transferring component's scope in every org", () =>
    loadScopeState(db, c.kind, [c]),
  );
  const orgs = await db
    .selectFrom("orgs")
    .select("id")
    .where("deleted_at", "is", null)
    .where("id", "!=", except)
    .orderBy("id")
    .execute();
  return orgs
    .map((o) => o.id)
    .filter((o) =>
      componentOn(c, pluginFactsOf(st, c.itemId, o), listedIn(st, c.id, o), switchOf(st, c.id, o)),
    );
}
