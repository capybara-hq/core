import { type RawBuilder, sql } from "kysely";
import type { BrowserKillEvidence } from "../client/kill-snapshot.js";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { asPlatform } from "../infra/database/org-scope.js";
import { PURGE_BATCH_SIZE } from "../retention/purge-batch.js";

const accountFields = ["people", "tokens", "appSessions", "shares", "auditEvents"] as const;

function accountMatches(accountId: string) {
  return sql.join(
    accountFields.map(
      (field) => sql`report->(${field}::text) @> jsonb_build_array(jsonb_build_object(
      'accountId', ${accountId}::text))`,
    ),
    sql` OR `,
  );
}

function orgMatches(orgId: string) {
  return sql`report->'affectedOrgIds' ? ${orgId}
    OR report->'shares' @> jsonb_build_array(jsonb_build_object('orgId', ${orgId}::text))
    OR report->'auditEvents' @> jsonb_build_array(jsonb_build_object('orgId', ${orgId}::text))`;
}

function filtered(field: string, remove: RawBuilder<unknown>) {
  return sql`${field}::text, coalesce((
    SELECT jsonb_agg(entry ORDER BY position)
    FROM jsonb_array_elements(k.report->(${field}::text)) WITH ORDINALITY AS x(entry, position)
    WHERE (${remove}) IS NOT TRUE
  ), '[]'::jsonb)`;
}

async function redactReportPage(
  db: KernelSchemaDb,
  matches: RawBuilder<unknown>,
  fields: RawBuilder<unknown>[],
): Promise<number> {
  const result = await sql`
    WITH page AS (
      SELECT id FROM capybara.extension_kill_exposures WHERE ${matches}
      ORDER BY id LIMIT ${PURGE_BATCH_SIZE} FOR UPDATE
    )
    UPDATE capybara.extension_kill_exposures k
    SET report = k.report || jsonb_build_object(${sql.join(fields)})
    FROM page WHERE k.id = page.id
  `.execute(db);
  return Number(result.numAffectedRows);
}

function snapshotAccountMatches(accountId: string) {
  return sql<boolean>`evidence->'loadedAccountIds' ? ${accountId}
    OR evidence->'activity' @> jsonb_build_array(jsonb_build_object('accountId', ${accountId}::text))`;
}

function snapshotOrgMatches(orgId: string) {
  return sql<boolean>`evidence->'affectedOrgIds' ? ${orgId}
    OR evidence->'activity' @> jsonb_build_array(jsonb_build_object('orgId', ${orgId}::text))`;
}

function redactSnapshots(
  db: KernelSchemaDb,
  matches: RawBuilder<boolean>,
  redact: (snapshot: BrowserKillEvidence) => BrowserKillEvidence,
): Promise<number> {
  // org-filter: deployment-wide pending snapshots can reference the subject across organizations.
  return asPlatform("Erase references in pending browser kill snapshots", async () => {
    const page = await db
      .selectFrom("extension_kill_snapshots")
      .selectAll()
      .where(matches)
      .orderBy("id")
      .limit(PURGE_BATCH_SIZE)
      .forUpdate()
      .execute();
    for (const { id, evidence } of page) {
      const remaining = redact(evidence);
      if (
        remaining.affectedOrgIds.length +
          remaining.loadedAccountIds.length +
          remaining.activity.length ===
        0
      ) {
        await db.deleteFrom("extension_kill_snapshots").where("id", "=", id).execute();
      } else {
        await db
          .updateTable("extension_kill_snapshots")
          .where("id", "=", id)
          .set({ evidence: JSON.stringify(remaining) })
          .execute();
      }
    }
    return page.length;
  });
}

/** Incident history remains usable for the people whose evidence is still present. */
export async function redactBrowserKillAccount(
  db: KernelSchemaDb,
  accountId: string,
): Promise<number> {
  const removed = await redactReportPage(
    db,
    accountMatches(accountId),
    accountFields.map((field) => filtered(field, sql`entry->>'accountId' = ${accountId}`)),
  );
  if (removed > 0) return removed;
  return redactSnapshots(db, snapshotAccountMatches(accountId), (snapshot) => ({
    ...snapshot,
    loadedAccountIds: snapshot.loadedAccountIds.filter((id) => id !== accountId),
    activity: snapshot.activity.filter((entry) => entry.accountId !== accountId),
  }));
}

export async function redactBrowserKillOrg(db: KernelSchemaDb, orgId: string): Promise<number> {
  const removed = await redactReportPage(db, orgMatches(orgId), [
    filtered("affectedOrgIds", sql`entry = to_jsonb(${orgId}::text)`),
    filtered("shares", sql`entry->>'orgId' = ${orgId}`),
    filtered("auditEvents", sql`entry->>'orgId' = ${orgId}`),
  ]);
  if (removed > 0) return removed;
  return redactSnapshots(db, snapshotOrgMatches(orgId), (snapshot) => ({
    ...snapshot,
    affectedOrgIds: snapshot.affectedOrgIds.filter((id) => id !== orgId),
    activity: snapshot.activity.filter((entry) => entry.orgId !== orgId),
  }));
}

async function hasReference(db: KernelSchemaDb, matches: RawBuilder<unknown>): Promise<boolean> {
  const result = await sql`SELECT FROM capybara.extension_kill_exposures
    WHERE ${matches} LIMIT 1`.execute(db);
  return result.rows.length > 0;
}

function hasSnapshotReference(db: KernelSchemaDb, matches: RawBuilder<boolean>): Promise<boolean> {
  // org-filter: deployment-wide residual check includes snapshots whose jobs are pending or failed.
  return asPlatform(
    "Verify pending browser kill references are erased",
    async () =>
      (await db
        .selectFrom("extension_kill_snapshots")
        .select("id")
        .where(matches)
        .limit(1)
        .executeTakeFirst()) !== undefined,
  );
}

export const browserKillAccountReference = async (db: KernelSchemaDb, accountId: string) =>
  (await hasReference(db, accountMatches(accountId))) ||
  hasSnapshotReference(db, snapshotAccountMatches(accountId));

export const browserKillOrgReference = async (db: KernelSchemaDb, orgId: string) =>
  (await hasReference(db, orgMatches(orgId))) ||
  hasSnapshotReference(db, snapshotOrgMatches(orgId));
