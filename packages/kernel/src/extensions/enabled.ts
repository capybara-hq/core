import { type Expression, sql } from "kysely";
import { orgUsable } from "../catalog/org-intent.js";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { installedGrantsReachOrg } from "./approved-permissions/predicates.js";
import { extensionSourcesQuery } from "./plugin-items.js";

type Key = string | Expression<string>;

/**
 * The names of the always-on extensions (a subquery with one column, `plugin`): required bootstrap
 * plugins and the extensions of live builtin platform plugins. They need no org switch in
 * organizations covered by their grants.
 */
export function alwaysOnExtensionsQuery(db: KernelSchemaDb, plugin?: string | Expression<string>) {
  const required = db
    .selectFrom("extension_installs as ri")
    .select("ri.name as plugin")
    .where("ri.required", "=", true);
  const builtin = db
    .selectFrom(extensionSourcesQuery(db, plugin).as("source"))
    .innerJoin("catalog_items as item", "item.id", "source.item_id")
    .select("source.plugin")
    .where("item.builtin", "=", true)
    .where("item.disabled", "=", false)
    .where("item.deleted_at", "is", null)
    .where("item.owner_org_id", "is", null);
  return (plugin === undefined ? required : required.where("ri.name", "=", plugin)).union(builtin);
}

/** The stored choice for this extension. An absent choice follows its source or default. */
export function extensionSwitch(db: KernelSchemaDb, orgId: Key, plugin: Key) {
  return db
    .selectFrom("component_org_switches as extension_switch")
    .select("extension_switch.enabled")
    .where("extension_switch.kind", "=", "extension")
    .where("extension_switch.org_id", "=", orgId)
    .where("extension_switch.component_id", "=", plugin);
}

/** The same intent predicate for point, org-list and membership-correlated reads. */
export function extensionIntent(
  db: KernelSchemaDb,
  orgId: Key,
  plugin: Key,
  proposedChoice?: boolean,
) {
  const org = db
    .selectFrom("orgs")
    .select("id")
    .where("id", "=", orgId)
    .where("deleted_at", "is", null);
  const required = db
    .selectFrom("extension_installs")
    .select("name")
    .where("name", "=", plugin)
    .where("required", "=", true);
  const sources = db
    .selectFrom(extensionSourcesQuery(db, plugin).as("source"))
    .crossJoinLateral((eb) =>
      db
        .selectFrom("catalog_items")
        .select([
          "id",
          "deleted_at",
          "disabled",
          "owner_org_id",
          "shareable",
          "scope",
          "builtin",
          "latest_version",
        ])
        .where("id", "=", eb.ref("source.item_id"))
        .limit(1)
        .as("source_item"),
    )
    .leftJoin("catalog_item_scope_orgs as source_org", (join) =>
      join.onRef("source_org.item_id", "=", "source.item_id").on("source_org.org_id", "=", orgId),
    )
    .select((eb) => [
      eb("source_item.deleted_at", "is", null).as("live"),
      eb
        .and([
          eb("source_item.builtin", "=", true),
          eb("source_item.disabled", "=", false),
          eb("source_item.owner_org_id", "is", null),
        ])
        .as("builtin"),
      eb
        .and([
          eb("source_item.disabled", "=", false),
          eb.or([
            eb("source_item.owner_org_id", "is", null),
            eb("source_item.owner_org_id", "=", orgId),
            eb.and([
              eb("source_item.shareable", "=", true),
              eb.exists(
                eb
                  .selectFrom("catalog_item_versions as published")
                  .select("published.item_id")
                  .whereRef("published.item_id", "=", "source_item.id")
                  .whereRef("published.version", "=", "source_item.latest_version")
                  .where("published.applied_at", "is not", null),
              ),
            ]),
          ]),
          eb.or([eb("source_item.scope", "!=", "named"), eb("source_org.item_id", "is not", null)]),
        ])
        .as("authorized"),
      orgUsable(db, orgId, eb.ref("source.item_id")).as("follows"),
    ]);
  const choice =
    proposedChoice === undefined
      ? extensionSwitch(db, orgId, plugin)
      : db.selectNoFrom(sql<boolean>`${proposedChoice}::boolean`.as("enabled"));
  return sql<boolean>`
    exists (${org}) AND (${installedGrantsReachOrg(db, plugin, orgId)}) AND (
      exists (${required})
      OR (
        SELECT CASE
          WHEN summary.builtin THEN true
          WHEN summary.all_sources = 0 THEN choice.enabled IS TRUE
          WHEN summary.live_sources = 1 THEN summary.follows AND choice.enabled IS NOT FALSE
          WHEN summary.live_sources > 1 THEN summary.authorized AND choice.enabled IS TRUE
          ELSE false
        END
        FROM (
          SELECT count(*) AS all_sources,
            count(*) FILTER (WHERE live) AS live_sources,
            bool_or(builtin) FILTER (WHERE live) AS builtin,
            bool_or(follows) FILTER (WHERE live) AS follows,
            bool_and(authorized) FILTER (WHERE live) AS authorized
          FROM (${sources}) AS source_intent
        ) AS summary
        LEFT JOIN (${choice}) AS choice ON true
      )
    )`;
}

/** The names enabled in an org, optionally narrowed to one extension in the outer query. */
export function enabledExtensionsQuery(db: KernelSchemaDb, orgId: Key, plugin?: Key) {
  if (plugin !== undefined) {
    return db
      .selectNoFrom(sql<string>`${plugin}`.as("plugin"))
      .where(extensionIntent(db, orgId, plugin));
  }
  const installed = db.selectFrom("extension_installs").select("name as plugin");
  const sources = db.selectFrom("extension_catalog_sources").select("plugin");
  const switches = db
    .selectFrom("component_org_switches")
    .select("component_id as plugin")
    .where("kind", "=", "extension")
    .where("org_id", "=", orgId);
  return db
    .selectFrom(installed.union(sources).union(switches).as("candidate"))
    .select("candidate.plugin")
    .where((eb) => extensionIntent(db, orgId, eb.ref("candidate.plugin")));
}

/** Test only the requested extension names when a deployment-wide reader needs org pairs. */
export function enabledExtensionsByOrg(db: KernelSchemaDb, plugins: readonly string[]) {
  const requested = db
    .selectNoFrom(sql<string>`unnest(${[...new Set(plugins)]}::text[])`.as("plugin"))
    .as("requested");
  return db
    .selectFrom("orgs as enabled_org")
    .crossJoin(requested)
    .select(["enabled_org.id as org_id", "requested.plugin"])
    .where("enabled_org.deleted_at", "is", null)
    .where(({ exists, ref }) =>
      exists(enabledExtensionsQuery(db, ref("enabled_org.id"), ref("requested.plugin"))),
    );
}

/** The enabled organization totals for a bounded page of extension names. */
export function extensionOrgCountsQuery(db: KernelSchemaDb, names: readonly string[]) {
  return db
    .selectFrom(enabledExtensionsByOrg(db, names).as("en"))
    .select(["en.plugin", (eb) => eb.fn.countAll<string>().as("n")])
    .groupBy("en.plugin");
}

/** Whether the extension has organization intent and the installed grants cover this org. */
export async function isExtensionEnabled(
  db: KernelSchemaDb,
  orgId: string,
  plugin: string,
): Promise<boolean> {
  const { enabled } = await db
    .selectNoFrom(extensionIntent(db, orgId, plugin).as("enabled"))
    .executeTakeFirstOrThrow();
  return enabled;
}

/**
 * The names of the required bootstrap plugins (installed with `required`): the ones that refuse
 * `extension.required` when switched off. Organization coverage still follows the grant.
 */
export async function requiredExtensions(db: KernelSchemaDb): Promise<Set<string>> {
  const rows = await db
    .selectFrom("extension_installs")
    .select("name")
    .where("required", "=", true)
    .execute();
  return new Set(rows.map((r) => r.name));
}

/** The names of extensions enabled by default in every organization their grants cover. */
export async function alwaysOnExtensions(db: KernelSchemaDb): Promise<Set<string>> {
  const rows = await alwaysOnExtensionsQuery(db).execute();
  return new Set(rows.map((r) => r.plugin));
}
