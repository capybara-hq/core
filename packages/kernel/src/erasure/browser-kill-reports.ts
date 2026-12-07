import { type RawBuilder, sql } from "kysely";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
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

/** Incident history remains usable for the people whose evidence is still present. */
export function redactBrowserKillAccount(db: KernelSchemaDb, accountId: string): Promise<number> {
  return redactReportPage(
    db,
    accountMatches(accountId),
    accountFields.map((field) => filtered(field, sql`entry->>'accountId' = ${accountId}`)),
  );
}

export function redactBrowserKillOrg(db: KernelSchemaDb, orgId: string): Promise<number> {
  return redactReportPage(db, orgMatches(orgId), [
    filtered("affectedOrgIds", sql`entry = to_jsonb(${orgId}::text)`),
    filtered("shares", sql`entry->>'orgId' = ${orgId}`),
    filtered("auditEvents", sql`entry->>'orgId' = ${orgId}`),
  ]);
}

async function hasReference(db: KernelSchemaDb, matches: RawBuilder<unknown>): Promise<boolean> {
  const result = await sql`SELECT FROM capybara.extension_kill_exposures
    WHERE ${matches} LIMIT 1`.execute(db);
  return result.rows.length > 0;
}

export const browserKillAccountReference = (db: KernelSchemaDb, accountId: string) =>
  hasReference(db, accountMatches(accountId));

export const browserKillOrgReference = (db: KernelSchemaDb, orgId: string) =>
  hasReference(db, orgMatches(orgId));
