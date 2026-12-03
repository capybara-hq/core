import type { Expression } from "kysely";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { extensionSourcesQuery } from "./plugin-items.js";

/**
 * Which extensions an organization has enabled. Two sources, and every reader goes through these
 * helpers so none of them misses one:
 * - `extension_org_configs.enabled` (the org's own switch);
 * - every always-on extension ({@link alwaysOnExtensionsQuery}): enabled in every org, existing and
 *   future, without an org config row, whatever such a row says. That is a required bootstrap
 *   plugin (`extension_installs.required`, package ecosystem spec §7) and an extension shipped in a
 *   builtin platform plugin (a live `catalog_items` row with `builtin`, recorded on its install or in
 *   `extension_catalog_sources`; a `builtin: true` bootstrap entry is builtin without being
 *   required). A builtin plugin is on in every org and its org switch is locked (`wantedOn`,
 *   `itemLocked`), so its extension must be on too: the scope sync leaves builtin items alone.
 * Neither checks that the extension is loaded on this replica or enabled on the deployment; callers
 * that need that check it themselves, as before. Plain SQL read on every call (no cache), so every
 * replica sees a change at once. `db` may be a transaction.
 */

/**
 * The names of the always-on extensions (a subquery with one column, `plugin`): required bootstrap
 * plugins and the extensions of live builtin platform plugins (see the file header).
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

/** The names of the extensions enabled in `orgId` (a subquery with one column, `plugin`). */
export function enabledExtensionsQuery(
  db: KernelSchemaDb,
  orgId: string | Expression<string>,
  plugin?: string | Expression<string>,
) {
  const switches = db
    .selectFrom("extension_org_configs as eoc")
    .select("eoc.plugin as plugin")
    .where("eoc.org_id", "=", orgId)
    .where("eoc.enabled", "=", true);
  return (plugin === undefined ? switches : switches.where("eoc.plugin", "=", plugin)).union(
    alwaysOnExtensionsQuery(db, plugin),
  );
}

/**
 * Every (org, extension) pair that is enabled, for queries that join it (columns `org_id`,
 * `plugin`): `.innerJoin(enabledExtensionsByOrg(db).as("en"), (j) => j.onRef("en.org_id", …)…)`.
 * Soft-deleted orgs are included, as their org config rows are; callers filter `orgs.deleted_at`.
 */
// org-filter: every (org, extension) pair by design; callers join it on their own org column
export function enabledExtensionsByOrg(db: KernelSchemaDb) {
  return db
    .selectFrom("extension_org_configs as eoc")
    .select(["eoc.org_id as org_id", "eoc.plugin as plugin"])
    .where("eoc.enabled", "=", true)
    .union(
      db
        .selectFrom("orgs as ro")
        .innerJoin(alwaysOnExtensionsQuery(db).as("ao"), (j) => j.onTrue())
        .select(["ro.id as org_id", "ao.plugin as plugin"]),
    );
}

/** Whether `plugin` is enabled in `orgId` (see the file header). */
export async function isExtensionEnabled(
  db: KernelSchemaDb,
  orgId: string,
  plugin: string,
): Promise<boolean> {
  const enabled = await db
    .selectNoFrom((eb) => eb.exists(enabledExtensionsQuery(db, orgId, plugin)).as("enabled"))
    .executeTakeFirstOrThrow();
  return enabled.enabled === true;
}

/**
 * The names of the required bootstrap plugins (installed with `required`): the ones that refuse
 * `extension.required`. Whether an extension is on in every org is {@link alwaysOnExtensions}.
 */
export async function requiredExtensions(db: KernelSchemaDb): Promise<Set<string>> {
  const rows = await db
    .selectFrom("extension_installs")
    .select("name")
    .where("required", "=", true)
    .execute();
  return new Set(rows.map((r) => r.name));
}

/** The names of the always-on extensions ({@link alwaysOnExtensionsQuery}). */
export async function alwaysOnExtensions(db: KernelSchemaDb): Promise<Set<string>> {
  const rows = await alwaysOnExtensionsQuery(db).execute();
  return new Set(rows.map((r) => r.plugin));
}
