import type { Logger } from "@capybara-hq/plugin-sdk";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import { ownedPlatformIds, pinnedTemplateLinksServed, platformOn } from "./platform.js";
import {
  baseQuery,
  normalized,
  type OrgQueryRow,
  type OwnTemplate,
  orgRaw,
  type RawRow,
  type TemplateRow,
} from "./types.js";

function resolveLinkedRow(
  r: OrgQueryRow,
  platform: ReadonlyMap<string, RawRow>,
  owned: ReadonlySet<string>,
): RawRow | null {
  const p = platform.get(r.platform_template_id as string);
  if (!p) return null;
  if (!owned.has(p.id)) return { ...p, id: r.id };
  if (r.current_version === p.version) {
    // the org's own template, promoted (ruling P3-3) at the same version: its own stored
    // version, so the roster and `subagent_started` see what they saw before
    return orgRaw(r);
  }
  // a newer platform version: under its id, with the copy's roster type
  return { ...p, id: r.id, plugin: r.plugin_name, ownedCopy: true };
}

/**
 * The org's live templates by id (`ids`; ids that are no usable template are missing): an org
 * template with its current version; an org copy linked to a platform template without a pin
 * (ruling B2) as that platform template's current version under the copy's id, while the platform
 * template is on in the org; a pinned copy as its own version while its platform template is on in
 * the org (ruling P2-18); a platform template id while it is on in the org, or, when an org row
 * of the same component (unlinked or pinned) wins its type, as that row (its `id` is the row's: the
 * roster lists the platform id as an alias). Deleted and foreign ids are left out. `log` receives
 * the type-clash warnings.
 */
export async function loadTemplates(
  db: KernelSchemaDb,
  orgId: string,
  ids: readonly string[],
  log?: Pick<Logger, "warn">,
): Promise<Map<string, TemplateRow>> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return new Map();
  const rows = await baseQuery(db, orgId).where("t.id", "in", unique).execute();
  const linked = new Set(
    rows.filter((r) => r.platform_template_id !== null && r.pinned_version === null),
  );
  const known = new Set(rows.map((r) => r.id));
  const platformIds = [
    ...new Set([
      ...unique.filter((id) => !known.has(id)),
      ...[...linked].map((r) => r.platform_template_id as string),
    ]),
  ];
  const on = await platformOn(db, orgId, platformIds, log);
  const platform = new Map(on.rows.map((p) => [p.id, p]));
  const owned = await ownedPlatformIds(
    db,
    orgId,
    [...linked].map((r) => r.platform_template_id as string),
  );
  // ruling P2-18: a pinned copy serves its own version while its platform template is on
  const pinnedOn = await pinnedTemplateLinksServed(db, orgId, [
    ...new Set(
      rows.flatMap((r) =>
        r.platform_template_id !== null && r.pinned_version !== null
          ? [r.platform_template_id]
          : [],
      ),
    ),
  ]);
  // a selected platform id shadowed by an org row of the same component resolves to that row
  const shadowIds = unique.filter((id) => !known.has(id) && on.shadowed.has(id));
  const shadowRows = new Map(
    (shadowIds.length === 0
      ? []
      : await baseQuery(db, orgId)
          .where("t.id", "in", [...new Set(shadowIds.map((id) => on.shadowed.get(id) as string))])
          .execute()
    ).map((r) => [r.id, orgRaw(r)]),
  );
  const raw: { key: string; row: RawRow }[] = [];
  for (const r of rows) {
    if (linked.has(r)) {
      const resolved = resolveLinkedRow(r, platform, owned);
      if (resolved) raw.push({ key: r.id, row: resolved });
      continue;
    }
    if (r.platform_template_id !== null && !pinnedOn.has(r.platform_template_id)) continue;
    raw.push({ key: r.id, row: orgRaw(r) });
  }
  for (const id of unique) {
    if (known.has(id)) continue;
    const p = platform.get(id);
    if (p) {
      raw.push({ key: id, row: p });
      continue;
    }
    const o = shadowRows.get(on.shadowed.get(id) ?? "");
    if (o) raw.push({ key: id, row: o });
  }
  const done = normalized(raw.map((x) => x.row));
  return new Map(raw.map((x, i) => [x.key, done[i] as TemplateRow]));
}

/**
 * The org's usable templates, by plugin (none first), name and id: its own live templates
 * (unlinked, or pinned while their platform template is on in the org, ruling P2-18) and the
 * platform templates on in the org (see {@link platformOn}). An org copy linked without a pin is
 * not listed: its platform template is; except the org's own template it promoted (ruling P3-3),
 * listed once under its own id instead of the platform template. `log` receives the type-clash
 * warnings.
 */
export async function usableTemplates(
  db: KernelSchemaDb,
  orgId: string,
  log?: Pick<Logger, "warn">,
): Promise<TemplateRow[]> {
  const own = await baseQuery(db, orgId)
    .where((eb) =>
      eb.or([eb("t.platform_template_id", "is", null), eb("t.pinned_version", "is not", null)]),
    )
    .execute();
  // ruling P2-18: a pinned copy follows its platform template's availability (the pin fixes the
  // version only)
  const pinnedOn = await pinnedTemplateLinksServed(db, orgId, [
    ...new Set(
      own.flatMap((r) => (r.platform_template_id === null ? [] : [r.platform_template_id])),
    ),
  ]);
  // the org's own templates it promoted: under their own ids, instead of their platform templates
  const promoted = await db
    .selectFrom("agent_templates as t")
    .innerJoin("platform_agent_templates as p", "p.id", "t.platform_template_id")
    .select(["t.id", "t.platform_template_id"])
    .where("t.org_id", "=", orgId)
    .where("t.deleted_at", "is", null)
    .where("t.pinned_version", "is", null)
    .where("p.owner_org_id", "=", orgId)
    .where("p.deleted_at", "is", null)
    .execute();
  const promotedTo = new Set(promoted.map((r) => r.platform_template_id as string));
  const served =
    promoted.length === 0
      ? []
      : [
          ...(
            await loadTemplates(
              db,
              orgId,
              promoted.map((r) => r.id),
              log,
            )
          ).values(),
        ];
  const rows = [
    ...normalized([
      ...own
        .filter((r) => r.platform_template_id === null || pinnedOn.has(r.platform_template_id))
        .map(orgRaw),
      ...(await platformOn(db, orgId, undefined, log)).rows.filter((p) => !promotedTo.has(p.id)),
    ]),
    ...served,
  ];
  const key = (t: TemplateRow) => [t.plugin ?? "", t.name, t.id] as const;
  return rows.sort((a, b) => {
    const [x, y] = [key(a), key(b)];
    for (let i = 0; i < x.length; i++) {
      if (x[i] !== y[i]) return (x[i] as string) < (y[i] as string) ? -1 : 1;
    }
    return 0;
  });
}

/**
 * The one "org's own template" predicate (rulings P3-6, P3-46, P4-13), shared by the template
 * routes and `OwnedItems`: the org's live row `id` is its own when it is an org template (no
 * plugin, no catalog item) that is unlinked, or linked without a pin to a live platform row the
 * org owns (promoted on share). Returns the row (`forUpdate`: locked), `{ own: false, name }` for
 * a row of the org that is not its own (a plugin's template, a copy of another owner's platform
 * template), or undefined when the org has no live row `id`.
 */
export async function readOwnTemplate(
  db: KernelSchemaDb,
  orgId: string,
  id: string,
  forUpdate: boolean,
): Promise<OwnTemplate | { own: false; name: string } | undefined> {
  let q = db
    .selectFrom("agent_templates as t")
    .leftJoin("platform_agent_templates as p", "p.id", "t.platform_template_id")
    .select([
      "t.id",
      "t.name",
      "t.current_version",
      "t.shareable",
      "t.plugin_name",
      "t.catalog_item_id",
      "t.platform_template_id",
      "t.pinned_version",
      "p.owner_org_id",
      "p.deleted_at as p_deleted_at",
    ])
    .where("t.id", "=", id)
    .where("t.org_id", "=", orgId)
    .where("t.deleted_at", "is", null);
  if (forUpdate) q = q.forUpdate("t");
  const r = await q.executeTakeFirst();
  if (!r) return undefined;
  const notOwn = { own: false as const, name: r.name };
  if (r.plugin_name !== null || r.catalog_item_id !== null) return notOwn;
  const own = {
    id: r.id,
    name: r.name,
    current_version: r.current_version,
    shareable: r.shareable,
  };
  if (r.platform_template_id === null) return { ...own, link: null };
  const promoted = r.pinned_version === null && r.owner_org_id === orgId && r.p_deleted_at === null;
  return promoted ? { ...own, link: r.platform_template_id } : notOwn;
}
