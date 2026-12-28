import { sql } from "kysely";
import { asPlatform } from "../../infra/database/org-scope.js";
import { sweepDisplayFiles } from "../catalog-files.js";
import type { PluginImportHost } from "./host.js";
import { CLEANUP_BATCH, PLUGIN_STAGING_TTL_MS } from "./types.js";

/**
 * Deletes expired staging rows and their object prefixes (maintenance job `app-staging-cleanup`),
 * then the unused display files (`sweepDisplayFiles`). Row by row: objects first, then the
 * row (a failed object delete keeps the row for the next round); concurrent replicas skip each
 * other's rows (`SKIP LOCKED`). Returns the rows deleted.
 */
export async function cleanupExpiredFlow(host: PluginImportHost): Promise<number> {
  const total = await host.cleanupStagingRows();
  // display files no version or staging lists (an abandoned import's), older than a staging
  try {
    // org-filter: deployment-wide display files can be retained by staging in any org.
    await asPlatform("collect display files unused by any version or staging row", () =>
      sweepDisplayFiles(host.db, PLUGIN_STAGING_TTL_MS),
    );
  } catch (err) {
    host.log.warn("cannot sweep unused catalog display files", { err });
  }
  return total;
}

/** The expired staging rows, batch by batch; returns the rows deleted. */
// org-filter: deployment-wide expiry sweep (maintenance job) over every org's staging rows
export async function cleanupStagingRowsFlow(host: PluginImportHost): Promise<number> {
  return asPlatform("deployment-wide expiry sweep", async () => {
    let total = 0;
    for (;;) {
      const batch = await host.db
        .selectFrom("plugin_import_staging")
        .select(["id", "object_prefix"])
        .where("expires_at", "<=", sql<Date>`now()`)
        .orderBy("expires_at")
        .limit(CLEANUP_BATCH)
        .execute();
      if (batch.length === 0) return total;
      let progressed = 0;
      for (const r of batch) {
        try {
          const done = await host.cleanupOne(r);
          if (done) {
            total++;
            progressed++;
          }
        } catch (err) {
          host.log.warn("cannot clean up an expired plugin import", { stagingId: r.id, err });
        }
      }
      if (progressed === 0 || batch.length < CLEANUP_BATCH) return total;
    }
  });
}

/**
 * One expired staging row (row lock, `SKIP LOCKED`): its objects, then the row; false when another
 * replica has it or it is gone.
 */
// org-filter: deployment-wide expiry sweep; the row id comes from the sweep's own read
export async function cleanupOneStagingRowIn(
  host: PluginImportHost,
  r: { id: string; object_prefix: string | null },
): Promise<boolean> {
  return asPlatform("deployment-wide expiry sweep", async () => {
    const t = host.db;
    const locked = await t
      .selectFrom("plugin_import_staging")
      .select("id")
      .where("id", "=", r.id)
      .where("expires_at", "<=", sql<Date>`now()`)
      .forUpdate()
      .skipLocked()
      .executeTakeFirst();
    if (!locked) return false;
    if (r.object_prefix) await host.files.deployment().deletePrefix(r.object_prefix);
    await t.deleteFrom("plugin_import_staging").where("id", "=", r.id).execute();
    return true;
  });
}
