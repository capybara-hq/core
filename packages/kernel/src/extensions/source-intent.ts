import { sql } from "kysely";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { asPlatform } from "../infra/database/org-scope.js";
import { alwaysOnExtensionsQuery, extensionIntent, extensionSwitch } from "./enabled.js";
import { extensionSourcesQuery } from "./plugin-items.js";

type SourceMode = "standalone" | "single" | "multiple" | "retired" | "locked";

interface SourceIntent {
  mode: SourceMode;
  defaults: { org_id: string; enabled: boolean }[];
}

async function sourceMode(db: KernelSchemaDb, plugin: string): Promise<SourceMode> {
  const alwaysOn = await alwaysOnExtensionsQuery(db, plugin).executeTakeFirst();
  if (alwaysOn) return "locked";
  const { sources, live } = await db
    .selectFrom(extensionSourcesQuery(db, plugin).as("source"))
    .innerJoin("catalog_items as item", "item.id", "source.item_id")
    .select(({ fn, eb }) => [
      fn.countAll<string>().as("sources"),
      fn
        .countAll<string>()
        .filterWhere(eb("item.deleted_at", "is", null))
        .as("live"),
    ])
    .executeTakeFirstOrThrow();
  if (Number(sources) === 0) return "standalone";
  if (Number(live) === 0) return "retired";
  return Number(live) === 1 ? "single" : "multiple";
}

/** Capture effective defaults before a source association changes under the extension install lock. */
export function captureSourceIntent(
  db: KernelSchemaDb,
  plugin: string,
  change: "add" | "retire",
): Promise<SourceIntent> {
  // org-filter: deployment-wide conversion of default extension intent after changing its sources
  return asPlatform("capture extension intent before changing sources", async () => {
    const mode = await sourceMode(db, plugin);
    const canChangeDefault =
      change === "add" ? mode === "standalone" || mode === "single" : mode === "multiple";
    if (!canChangeDefault) return { mode, defaults: [] };
    const defaults = await db
      .selectFrom("orgs")
      .select("orgs.id as org_id")
      .select(({ ref }) => extensionIntent(db, ref("orgs.id"), plugin).as("enabled"))
      .where("deleted_at", "is", null)
      .where(({ ref, not, exists }) => not(exists(extensionSwitch(db, ref("orgs.id"), plugin))))
      .execute();
    return { mode, defaults };
  });
}

/** Keep prior defaults when the new source shape authorizes the same state. */
export async function restoreSourceIntent(
  db: KernelSchemaDb,
  plugin: string,
  before: SourceIntent,
  actor: string | null,
): Promise<void> {
  if (before.defaults.length === 0) return;
  // org-filter: deployment-wide conversion of default extension intent after changing its sources
  await asPlatform("preserve extension intent across source changes", async () => {
    const mode = await sourceMode(db, plugin);
    if (mode === before.mode || mode === "retired" || mode === "locked") return;
    const enabled = mode !== "single";
    const affected = before.defaults
      .filter((choice) => choice.enabled === enabled)
      .map((choice) => choice.org_id);
    if (affected.length === 0) return;
    await db
      .insertInto("component_org_switches")
      .columns(["kind", "component_id", "org_id", "enabled", "updated_by"])
      .expression(
        db
          .selectFrom("orgs")
          .select([
            sql<"extension">`'extension'`.as("kind"),
            sql<string>`${plugin}`.as("component_id"),
            "orgs.id as org_id",
            sql<boolean>`${enabled}::boolean`.as("enabled"),
            sql<string | null>`${actor}`.as("updated_by"),
          ])
          .where(sql<boolean>`orgs.id = ANY(${affected}::text[])`)
          .where(
            ({ ref }) => sql<boolean>`${extensionIntent(db, ref("orgs.id"), plugin)} <> ${enabled}`,
          )
          .where(
            ({ ref }) =>
              sql<boolean>`${extensionIntent(db, ref("orgs.id"), plugin, enabled)} = ${enabled}`,
          ),
      )
      .onConflict((conflict) => conflict.columns(["kind", "component_id", "org_id"]).doNothing())
      .execute();
  });
}
