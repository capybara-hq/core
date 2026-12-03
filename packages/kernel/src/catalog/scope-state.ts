import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { orgPluginDirectIntent, orgPluginEffectIntent, orgSees, orgUsable } from "./org-intent.js";

/** Whether the item's own scope wants it on in the org, independent of dependencies. */
export async function wantedByScope(
  db: KernelSchemaDb,
  orgId: string,
  itemId: string,
): Promise<boolean> {
  const item = await orgPluginDirectIntent(db, orgId)
    .where("item.id", "=", itemId)
    .executeTakeFirst();
  return item?.directIntent === true;
}

/** The committed plugin intent, including any authorized dependency root. */
export async function pluginUsable(
  db: KernelSchemaDb,
  orgId: string,
  itemId: string,
): Promise<boolean> {
  const row = await db
    .selectNoFrom(orgUsable(db, orgId, itemId).as("usable"))
    .executeTakeFirstOrThrow();
  return row.usable;
}

/** Direct intent still owes an effect attempt when a blocked dependency denies execution. */
export async function pluginEffectsWanted(
  db: KernelSchemaDb,
  orgId: string,
  itemId: string,
): Promise<boolean> {
  const row = await db
    .selectNoFrom(orgPluginEffectIntent(db, orgId, itemId).as("wanted"))
    .executeTakeFirstOrThrow();
  return row.wanted;
}

/**
 * A scope sync install (`via: "scope"`) found, under the org row lock, that the item is no longer
 * wanted in the org (a person switched it off, or the scope changed, after the sync's decision):
 * nothing was written; the sync treats it as converged.
 */
export class ScopeNoLongerWanted extends Error {
  constructor(
    readonly orgId: string,
    readonly itemId: string,
  ) {
    super(`Plugin ${itemId} is no longer wanted in org ${orgId} by its scope`);
    this.name = "ScopeNoLongerWanted";
  }
}

/**
 * A scope sync uninstall (`via: "scope"`) found, under the org row lock, that the item is wanted
 * in the org again (a person switched it on, or the scope changed, after the sync's decision), or
 * that another live install of the org depends on it: nothing was written; the sync treats it as
 * converged.
 */
export class ScopeStillWanted extends Error {
  constructor(
    readonly orgId: string,
    readonly itemId: string,
  ) {
    super(`Plugin ${itemId} is still wanted in org ${orgId}`);
    this.name = "ScopeStillWanted";
  }
}

/**
 * The items among `itemIds` (live ones) the org can see in its catalog: offered to it (`all`,
 * `optional`, builtin, or `named` with the org listed) or requestable (`named`, shown to other
 * orgs, through the share gate). A hidden `named` item outside its list is left out, so nothing
 * reveals it to the org.
 */
export async function itemsSeenBy(
  db: KernelSchemaDb,
  orgId: string,
  itemIds: readonly string[],
  view: "catalog" | "offered" = "catalog",
): Promise<Set<string>> {
  if (itemIds.length === 0) return new Set();
  const items = await orgSees(db, orgId, true, view)
    .select("item.id")
    .where("item.id", "in", [...itemIds])
    .execute();
  return new Set(items.map((item) => item.id));
}
