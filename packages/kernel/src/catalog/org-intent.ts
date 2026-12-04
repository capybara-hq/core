import { type Expression, sql } from "kysely";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import type { PluginScope } from "./scope.js";

type Key = string | Expression<string>;

export const DEPENDENCY_DEPTH_LIMIT = 10;

export interface ProposedPluginScope {
  itemId: string;
  scope: PluginScope;
  orgs: string[];
  disabled: boolean;
  resetComponents: boolean;
}

function proposed<T>(
  item: "item" | "target" | "parent" | "dep",
  proposal: ProposedPluginScope | undefined,
  stored: Expression<T>,
  next: Expression<T>,
): Expression<T> {
  return proposal === undefined
    ? stored
    : sql<T>`CASE WHEN ${sql.ref(`${item}.id`)} = ${proposal.itemId} THEN ${next} ELSE ${stored} END`;
}

function orgCatalogItems(db: KernelSchemaDb, orgId: Key, isAdmin: boolean) {
  return db
    .selectFrom("catalog_items as item")
    .leftJoin("catalog_item_scope_orgs as named", (join) =>
      join.onRef("named.item_id", "=", "item.id").on("named.org_id", "=", orgId),
    )
    .where("item.deleted_at", "is", null)
    .where((eb) =>
      eb.or([
        eb("item.owner_org_id", "is", null),
        eb("item.owner_org_id", "=", orgId),
        eb.and([
          eb("item.shareable", "=", true),
          eb.exists(
            eb
              .selectFrom("catalog_item_versions as visible_version")
              .select("visible_version.item_id")
              .whereRef("visible_version.item_id", "=", "item.id")
              .whereRef("visible_version.version", "=", "item.latest_version")
              .where("visible_version.applied_at", "is not", null),
          ),
        ]),
      ]),
    )
    .$if(!isAdmin, (q) => q.where("item.disabled", "=", false));
}

/** Shared ownership gate used before applying the subject's offer or intent. */
export function orgCatalogAdmits(db: KernelSchemaDb, orgId: Key, itemId: Key) {
  return sql<boolean>`exists (${orgCatalogItems(db, orgId, true)
    .select("item.id")
    .where("item.id", "=", itemId)})`;
}

/** Catalog visibility for one org. A named association never widens the owner's share gate. */
export function orgSees(
  db: KernelSchemaDb,
  orgId: Key,
  isAdmin: boolean,
  view: "catalog" | "offered" = "catalog",
) {
  return orgCatalogItems(db, orgId, isAdmin).where((eb) =>
    eb.or([
      eb("item.builtin", "=", true),
      eb("item.scope", "!=", "named"),
      eb("named.item_id", "is not", null),
      ...(view === "catalog" ? [eb("item.shown_to_others", "=", true)] : []),
      orgUsable(db, orgId, eb.ref("item.id")),
    ]),
  );
}

/** Project a catalog item's direct intent, before considering dependency roots. */
export function orgPluginDirectIntent(
  db: KernelSchemaDb,
  orgId: Key,
  proposal?: ProposedPluginScope,
  offItemId?: string,
) {
  const scope = proposed(
    "item",
    proposal,
    sql<string>`item.scope`,
    sql<string>`${proposal?.scope}::text`,
  );
  const enabled = proposed(
    "item",
    proposal,
    sql<boolean>`NOT item.disabled`,
    sql<boolean>`${!proposal?.disabled}::boolean`,
  );
  const listed = proposed(
    "item",
    proposal,
    sql<boolean>`named.item_id IS NOT NULL`,
    sql<boolean>`${orgId} = ANY(${proposal?.orgs}::text[])`,
  );
  return orgCatalogItems(db, orgId, true)
    .leftJoin("catalog_item_org_switches as org_switch", (join) =>
      join.onRef("org_switch.item_id", "=", "item.id").on("org_switch.org_id", "=", orgId),
    )
    .select(
      sql<boolean>`(${enabled} AND ${offItemId === undefined ? sql`true` : sql`item.id <> ${offItemId}`} AND (
      (item.builtin AND item.owner_org_id IS NULL) OR
      (${scope} = 'optional' AND org_switch.enabled IS TRUE) OR
      ((${scope} = 'all' OR (${scope} = 'named' AND ${listed})) AND org_switch.enabled IS NOT FALSE)
    ))`.as("directIntent"),
    );
}

/** The live catalog and ownership gate for every item in the selected dependency graph. */
function graphAdmits(
  alias: "target" | "parent" | "dep",
  orgId: Key,
  proposal?: ProposedPluginScope,
) {
  const item = sql.table(alias);
  const enabled = proposed(
    alias,
    proposal,
    sql<boolean>`NOT ${item}.disabled`,
    sql<boolean>`${!proposal?.disabled}::boolean`,
  );
  return sql<boolean>`
    ${item}.deleted_at IS NULL AND ${enabled}
    AND (
      ${item}.owner_org_id IS NULL OR ${item}.owner_org_id = ${orgId}
      OR (${item}.shareable AND EXISTS (
        SELECT 1 FROM capybara.catalog_item_versions AS published
        WHERE published.item_id = ${item}.id
          AND published.version = ${item}.latest_version
          AND published.applied_at IS NOT NULL
      ))
    )`;
}

/** Declared dependencies always apply. An implied provider follows its template's own intent. */
function edgeApplies(orgId: Key, proposal?: ProposedPluginScope) {
  const follows = proposed(
    "parent",
    proposal,
    sql<boolean>`template.scope_mode = 'follow'`,
    sql<boolean>`${proposal?.resetComponents ?? false} OR template.scope_mode = 'follow'`,
  );
  return sql<boolean>`(
    edge.template_id = '' OR EXISTS (
      SELECT 1
      FROM capybara.platform_connector_templates AS template
      LEFT JOIN capybara.component_org_switches AS choice
        ON choice.kind = 'connector_template' AND choice.component_id = template.id
        AND choice.org_id = ${orgId}
      LEFT JOIN capybara.component_scope_orgs AS named
        ON named.kind = 'connector_template' AND named.component_id = template.id
        AND named.org_id = ${orgId}
      WHERE template.id = edge.template_id
        AND template.deleted_at IS NULL AND NOT template.disabled
        AND (template.owner_org_id IS NULL OR template.owner_org_id = ${orgId} OR template.shareable)
        AND CASE WHEN ${follows} THEN
            CASE WHEN (NOT parent.builtin OR parent.owner_org_id IS NOT NULL)
                AND template.file->>'defaultEnabled' = 'false'
              THEN choice.enabled IS TRUE ELSE choice.enabled IS NOT FALSE END
          WHEN template.scope = 'optional' THEN choice.enabled IS TRUE
          ELSE (template.scope = 'all' OR named.component_id IS NOT NULL)
            AND choice.enabled IS NOT FALSE
        END
    )
  )`;
}

/** Implied providers must be offered to the org. Only a declared dependency can lift that gate. */
function edgeAdmitsTarget(orgId: Key, proposal?: ProposedPluginScope) {
  const scope = proposed(
    "dep",
    proposal,
    sql<string>`dep.scope`,
    sql<string>`${proposal?.scope}::text`,
  );
  const listed = proposed(
    "dep",
    proposal,
    sql<boolean>`EXISTS (
      SELECT 1 FROM capybara.catalog_item_scope_orgs AS offer
      WHERE offer.item_id = dep.id AND offer.org_id = ${orgId}
    )`,
    sql<boolean>`${orgId} = ANY(${proposal?.orgs}::text[])`,
  );
  return sql<boolean>`(
    edge.template_id = '' OR ${scope} <> 'named' OR dep.builtin OR ${listed}
  )`;
}

/**
 * Find directly enabled roots using the reverse index. Check the selected graph of each root
 * for missing or ineligible dependencies. Deduplication by depth bounds repeated diamond paths
 * and turns cycles and over-deep graphs into denials.
 */
export function orgUsable(
  db: KernelSchemaDb,
  orgId: Key,
  itemId: string | Expression<string | null>,
  proposal?: ProposedPluginScope,
  offItemId?: string,
) {
  const direct = orgPluginDirectIntent(db, orgId, proposal, offItemId)
    .where("item.id", "=", sql<string>`reach.id`)
    .limit(1);
  return sql<boolean>`exists (
    WITH RECURSIVE reach(id, version) AS (
      SELECT target.id, coalesce(target.platform_synced_version, target.latest_version)
      FROM capybara.catalog_items AS target
      WHERE target.id = ${itemId} AND ${graphAdmits("target", orgId, proposal)}
        AND EXISTS (SELECT 1 FROM capybara.orgs AS live_org WHERE live_org.id = ${orgId} AND live_org.deleted_at IS NULL)
      UNION
      SELECT parent.id, edge.item_version
      FROM reach
      JOIN LATERAL (
        SELECT item_id, item_version, template_id
        FROM capybara.catalog_dependency_edges
        WHERE dependency_item_id = reach.id AND dependency_version = reach.version
        OFFSET 0
      ) AS edge ON true
      JOIN capybara.catalog_items AS parent ON parent.id = edge.item_id
      WHERE ${graphAdmits("parent", orgId, proposal)}
        AND edge.item_version = coalesce(parent.platform_synced_version, parent.latest_version)
        AND ${edgeApplies(orgId, proposal)}
    ), roots AS (
      SELECT reach.id, reach.version FROM reach
      JOIN LATERAL (${direct}) AS root ON root."directIntent"
    ), requirements(root_id, id, version, depth, blocked) AS (
      SELECT roots.id, roots.id, roots.version, 0, false FROM roots
      UNION
      SELECT requirements.root_id, dep.id, edge.dependency_version, requirements.depth + 1,
        dep.id IS NULL OR requirements.depth >= ${DEPENDENCY_DEPTH_LIMIT}
      FROM requirements
      JOIN LATERAL (
        SELECT item_id, template_id, dependency_item_id, dependency_version
        FROM capybara.catalog_dependency_edges
        WHERE item_id = requirements.id AND item_version = requirements.version
        OFFSET 0
      ) AS edge ON true
      JOIN capybara.catalog_items AS parent ON parent.id = edge.item_id
      LEFT JOIN capybara.catalog_items AS dep
        ON dep.id = edge.dependency_item_id
        AND coalesce(dep.platform_synced_version, dep.latest_version) = edge.dependency_version
        AND ${graphAdmits("dep", orgId, proposal)} AND ${edgeAdmitsTarget(orgId, proposal)}
      WHERE NOT requirements.blocked AND ${edgeApplies(orgId, proposal)}
    )
    SELECT 1 FROM roots
    WHERE NOT EXISTS (
      SELECT 1 FROM requirements WHERE requirements.root_id = roots.id AND requirements.blocked
    )
  )`;
}

/** Content lost when the org stops following one root, while other roots remain available. */
export async function contentLostWhenOff(
  db: KernelSchemaDb,
  orgId: string,
  itemId: string,
): Promise<string[]> {
  const candidateId = sql.ref<string>("affected.id");
  const { rows } = await sql<{ id: string }>`
    WITH RECURSIVE affected(id) AS (
      SELECT id FROM capybara.catalog_items WHERE id = ${itemId}
      UNION
      SELECT edge.dependency_item_id
      FROM affected
      JOIN capybara.catalog_items AS parent ON parent.id = affected.id
      JOIN capybara.catalog_dependency_edges AS edge ON edge.item_id = parent.id
        AND edge.item_version = coalesce(parent.platform_synced_version, parent.latest_version)
      WHERE edge.dependency_item_id IS NOT NULL
    )
    SELECT id FROM affected
    WHERE ${orgUsable(db, orgId, candidateId)}
      AND NOT ${orgUsable(db, orgId, candidateId, undefined, itemId)}
    ORDER BY id
  `.execute(db);
  return rows.map((row) => row.id);
}

/** Setup attempts also surface failures for an authorized direct choice with a blocked dependency. */
export function orgPluginEffectIntent(db: KernelSchemaDb, orgId: Key, itemId: string) {
  const direct = orgPluginDirectIntent(db, orgId).where("item.id", "=", itemId);
  return sql<boolean>`(
    coalesce((${direct}), false) OR ${orgUsable(db, orgId, itemId)}
  )`;
}

/** Filter existing display rows with the same visibility projection as the catalog query. */
export async function visibleCatalogRows<T extends { id: string }>(
  db: KernelSchemaDb,
  rows: T[],
  orgId: string,
  isAdmin: boolean,
): Promise<T[]> {
  if (rows.length === 0) return [];
  const visible = await orgSees(db, orgId, isAdmin)
    .select("item.id")
    .where("item.id", "in", [...new Set(rows.map((row) => row.id))])
    .execute();
  const ids = new Set(visible.map((row) => row.id));
  return rows.filter((row) => ids.has(row.id));
}
