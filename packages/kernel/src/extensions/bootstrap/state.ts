import { sql } from "kysely";
import { audit } from "../../identity/audit.js";
import {
  bootstrapExtraSha256,
  type ExtraManifestTraces,
  type MergedBootstrapManifest,
} from "../bootstrap-extra.js";
import { bootstrapManifestSha256 } from "../bootstrap-manifest.js";
import type { BootstrapContext } from "./context.js";
import type { BootstrapEntryResult, BootstrapResult, PlatformVersionInfo } from "./types.js";

/** The recorded result of the manifest's run when it counts as done (`isDone`). */
export async function recordedBootstrapRun(
  ctx: BootstrapContext,
  manifest: MergedBootstrapManifest,
): Promise<BootstrapResult | undefined> {
  const manifestSha256 = bootstrapManifestSha256(manifest);
  const row = await ctx.db
    .selectFrom("bootstrap_runs")
    .select("results")
    .where("manifest_sha256", "=", manifestSha256)
    .executeTakeFirst();
  if (row === undefined) return undefined;
  const latest = await ctx.db
    .selectFrom("bootstrap_runs")
    .select(["manifest_sha256", "extra_sha256"])
    .orderBy("completed_at", "desc")
    .orderBy("manifest_sha256")
    .limit(1)
    .executeTakeFirstOrThrow();
  if (
    latest.manifest_sha256 !== manifestSha256 &&
    latest.extra_sha256 !== bootstrapExtraSha256(manifest)
  ) {
    return undefined;
  }
  return { manifestSha256, results: row.results as BootstrapEntryResult[] };
}

/** The results of the last completed run (undefined before any run completed). */
export async function lastBootstrapRunResults(
  ctx: BootstrapContext,
): Promise<BootstrapEntryResult[] | undefined> {
  const row = await ctx.db
    .selectFrom("bootstrap_runs")
    .select("results")
    .orderBy("completed_at", "desc")
    .orderBy("manifest_sha256")
    .limit(1)
    .executeTakeFirst();
  return row?.results as BootstrapEntryResult[] | undefined;
}

/** The entry names the last completed run handled (undefined before any run completed). */
export async function lastBootstrapRunNames(
  ctx: BootstrapContext,
): Promise<Set<string> | undefined> {
  const results = await lastBootstrapRunResults(ctx);
  if (!results) return undefined;
  return new Set(
    results
      .filter((r) => r.action !== "refused" && r.action !== "required_cleared")
      .map((r) => r.name),
  );
}

/**
 * What an extra manifest left ({@link ExtraManifestTraces}): the config-managed marketplaces
 * (`managed = 'config'`) and the entries the last completed run flagged `extra`. A process
 * without an extra manifest that finds any is configured differently from the ones that wrote
 * them (rulings R14, R17). An entry a built-in manifest dropped is never flagged, so it is no
 * trace.
 */
export async function readExtraManifestTraces(ctx: BootstrapContext): Promise<ExtraManifestTraces> {
  const rows = await ctx.db
    .selectFrom("marketplaces")
    .select("name")
    .where("managed", "=", "config")
    .orderBy("name")
    .execute();
  // A run that started writing and has not completed is the latest state (R19)
  const started = await ctx.db
    .selectFrom("bootstrap_run_started")
    .select("extra_plugins")
    .executeTakeFirst();
  const plugins =
    started !== undefined
      ? [...(started.extra_plugins as string[])]
      : ((await lastBootstrapRunResults(ctx)) ?? [])
          .filter((r) => r.extra === true)
          .map((r) => r.name);
  return { marketplaces: rows.map((r) => r.name), plugins: plugins.sort() };
}

/** The run has started writing: the `bootstrap_run_started` row names its extra entries. */
export async function writeBootstrapStarted(
  ctx: BootstrapContext,
  manifestSha256: string,
  extraPlugins: string[],
): Promise<void> {
  const values = {
    manifest_sha256: manifestSha256,
    extra_plugins: JSON.stringify(extraPlugins),
    started_at: sql<Date>`now()` as unknown as Date,
  };
  await ctx.db
    .insertInto("bootstrap_run_started")
    .values(values)
    .onConflict((oc) => oc.column("singleton").doUpdateSet(values))
    .execute();
}

/**
 * The `bootstrap_runs` row (again with the current time and results when the manifest ran before:
 * it is then the latest completed run, R18), the `bootstrap.completed` audit and the end of the
 * started run, in one transaction.
 */
export async function writeBootstrapDone(
  ctx: BootstrapContext,
  manifestSha256: string,
  extraSha256: string | null,
  results: BootstrapEntryResult[],
): Promise<void> {
  const values = {
    completed_at: sql<Date>`now()` as unknown as Date,
    results: JSON.stringify(results),
    extra_sha256: extraSha256,
  };
  await ctx.db
    .insertInto("bootstrap_runs")
    .values({ manifest_sha256: manifestSha256, ...values })
    .onConflict((oc) => oc.column("manifest_sha256").doUpdateSet(values))
    .execute();
  await ctx.db.deleteFrom("bootstrap_run_started").execute();
  await audit(ctx.db, {
    action: "bootstrap.completed",
    target: manifestSha256,
    detail: { manifestSha256, results },
  });
}

/**
 * The live (not deleted) platform catalog item of this name: its platform version (the one orgs
 * install, else its latest) and where that version came from. undefined: no such item.
 */
export async function readPlatformVersion(
  ctx: BootstrapContext,
  name: string,
): Promise<PlatformVersionInfo | undefined> {
  const row = await ctx.db
    .selectFrom("catalog_items as i")
    .leftJoin("catalog_item_versions as v", (j) =>
      j
        .onRef("v.item_id", "=", "i.id")
        .on("v.version", "=", sql<string>`coalesce(i.platform_synced_version, i.latest_version)`),
    )
    .select([
      "i.id",
      sql<string>`coalesce(i.platform_synced_version, i.latest_version)`.as("version"),
      "v.source",
      "i.disabled",
    ])
    .where("i.name", "=", name)
    .where("i.owner_org_id", "is", null)
    .where("i.deleted_at", "is", null)
    .executeTakeFirst();
  return (
    row && {
      itemId: row.id,
      version: row.version,
      source: row.source ?? null,
      disabled: row.disabled,
    }
  );
}

/**
 * The catalog item of a bootstrap entry follows `required` / `builtin`: such an entry is builtin,
 * offered to every org (scope `all`, which an org admin cannot switch off) and not disabled
 * (migration 0075 could leave a required plugin disabled); an entry that stops being required or
 * builtin is no longer builtin and keeps scope `all` (the admin may change it from then on).
 * Only the platform item: an org-owned item of the same name (the entry then fails with
 * `plugin.name_taken`) is never touched.
 *
 * A demoted item owes its scope sync in the same transaction (`ctx.demoted`): its extension
 * was on in every org without an org row (always-on), and from now on the sync's org install
 * keeps it on where the scope wants it.
 */
export async function writeMarkBuiltin(
  ctx: BootstrapContext,
  name: string,
  builtin: boolean,
): Promise<void> {
  const touch = { updated_at: sql<Date>`now()` as unknown as Date };
  if (builtin) {
    await ctx.db
      .updateTable("catalog_items")
      .set({
        builtin: true,
        scope: "all",
        disabled: false,
        ...touch,
      })
      .where("name", "=", name)
      .where("owner_org_id", "is", null)
      .where("deleted_at", "is", null)
      .where((eb) =>
        eb.or([eb("builtin", "=", false), eb("scope", "<>", "all"), eb("disabled", "=", true)]),
      )
      .execute();
    return;
  }
  const rows = await ctx.db
    .updateTable("catalog_items")
    .set({ builtin: false, ...touch })
    .where("name", "=", name)
    .where("owner_org_id", "is", null)
    .where("deleted_at", "is", null)
    .where("builtin", "=", true)
    .returning("id")
    .execute();
  await ctx.demoted(rows.map((r) => r.id));
}

/**
 * Install records still `required` whose entry left the manifest lose `required`; the catalog
 * items of entries that left lose `builtin` and owe their scope sync (`ctx.demoted`).
 */
export async function writeClearRemoved(
  ctx: BootstrapContext,
  manifest: MergedBootstrapManifest,
): Promise<BootstrapEntryResult[]> {
  const names = manifest.plugins.map((p) => p.name);
  let q = ctx.db
    .updateTable("extension_installs")
    .set({ required: false })
    .where("required", "=", true);
  if (names.length > 0) q = q.where("name", "not in", names);
  const rows = await q.returning(["name", "version"]).execute();
  for (const r of rows) await ctx.markBuiltin(r.name, false);
  // A declarative plugin has no install record: clear builtin by catalog name
  let items = ctx.db
    .updateTable("catalog_items")
    .set({ builtin: false, updated_at: sql<Date>`now()` as unknown as Date })
    .where("builtin", "=", true)
    .where("owner_org_id", "is", null)
    .where("deleted_at", "is", null);
  if (names.length > 0) items = items.where("name", "not in", names);
  await ctx.demoted((await items.returning("id").execute()).map((r) => r.id));
  return rows.map((r) => ({ name: r.name, action: "required_cleared", version: r.version }));
}
