import type { Expression } from "kysely";
import type { KernelSchemaDb } from "../db/kernel-schema.js";

/** Catalog visibility for one org. A named association never widens the owner's share gate. */
export function orgSees(db: KernelSchemaDb, orgId: string | Expression<string>, isAdmin: boolean) {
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
    .where((eb) =>
      eb.or([
        eb("item.builtin", "=", true),
        eb("item.scope", "!=", "named"),
        eb("named.item_id", "is not", null),
        eb("item.shown_to_others", "=", true),
      ]),
    )
    .$if(!isAdmin, (q) => q.where("item.disabled", "=", false));
}

/** Project a catalog item's direct intent, before considering dependency roots. */
export function orgPluginDirectIntent(
  db: KernelSchemaDb,
  orgId: string | Expression<string>,
  isAdmin: boolean,
) {
  return orgSees(db, orgId, isAdmin)
    .leftJoin("catalog_item_org_switches as org_switch", (join) =>
      join.onRef("org_switch.item_id", "=", "item.id").on("org_switch.org_id", "=", orgId),
    )
    .select((eb) =>
      eb
        .and([
          eb("item.disabled", "=", false),
          eb.or([
            eb("item.builtin", "=", true),
            eb.and([eb("item.scope", "=", "optional"), eb("org_switch.enabled", "is", true)]),
            eb.and([
              eb.or([
                eb("item.scope", "=", "all"),
                eb.and([eb("item.scope", "=", "named"), eb("named.item_id", "is not", null)]),
              ]),
              eb("org_switch.enabled", "is not", false),
            ]),
          ]),
        ])
        .as("directIntent"),
    );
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
