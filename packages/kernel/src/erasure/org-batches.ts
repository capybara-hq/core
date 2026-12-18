import { sql } from "kysely";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { asPlatform, currentScope } from "../infra/database/org-scope.js";
import { PURGE_BATCH_SIZE } from "../retention/purge-batch.js";
import { browserKillOrgReference, redactBrowserKillOrg } from "./browser-kill-reports.js";
import { orgDeviceBlocker } from "./device-cleanup.js";
import {
  auditDebtDiscard,
  type DiscardRow,
  debtProjection,
  discardJournalBatch,
} from "./device-discard.js";
import { orgCatalogDrift } from "./org-catalog.js";
import {
  anonymousAccountRule,
  childReferences,
  delegatedRules,
  directOrg,
  lateRules,
  type OrgRule,
  rowRules,
} from "./org-rules.js";
import { purgeReloginPage } from "./relogin.js";

export { orgCatalogDrift };

type Result = { removed: number; blocked?: string };
const done: Result = { removed: 0 };
const tableName = (rule: OrgRule) => sql.id("capybara", rule.table);

// The worker owns the admission lock, commits progress with the batch, and reconciles external
// resources before entering these phases. Recheck scope and state before every destructive batch.
async function preflight(db: KernelSchemaDb, orgId: string) {
  const scope = currentScope();
  if (scope?.kind !== "org" || scope.orgId !== orgId) return "org-scope";
  const drift = await orgCatalogDrift(db);
  if (drift) return drift;
  const tombstone = await db
    .selectFrom("orgs")
    .select("id")
    .where("id", "=", orgId)
    .where("deleted_at", "is not", null)
    .executeTakeFirst();
  return tombstone ? orgDeviceBlocker(db, orgId) : "org-tombstone";
}

async function firstRemaining(db: KernelSchemaDb, orgId: string, rules: readonly OrgRule[]) {
  const tests = rules.map(
    (rule, i) => sql`WHEN EXISTS (
    SELECT FROM ${tableName(rule)} WHERE ${sql.raw(rule.predicate)}
  ) THEN ${i}::integer`,
  );
  const { rows } = await sql<{ idx: number | null }>`
    WITH subject AS (SELECT ${orgId}::text AS id)
    SELECT CASE ${sql.join(tests, sql` `)} END AS idx
  `.execute(db);
  const idx = rows[0]?.idx;
  return idx == null ? undefined : rules[idx];
}

// Some single-column FKs identify an object without enforcing that its org agrees with
// the child's. Detect inconsistent survivors before deleting even the object's versions.
const directChildren = new Set(
  [...rowRules, ...delegatedRules]
    .filter((rule) => rule.predicate === directOrg)
    .map((rule) => rule.table),
);
const survivorRules: OrgRule[] = [];
for (const parent of rowRules) {
  for (const [child, join] of childReferences[parent.table] ?? []) {
    if (directChildren.has(child)) {
      survivorRules.push({
        ...parent,
        predicate: `${parent.predicate} AND EXISTS (
          SELECT FROM capybara.${child} child WHERE ${join.replaceAll("parent.", `${parent.table}.`)}
          AND child.org_id IS DISTINCT FROM (SELECT id FROM subject))`,
      });
    }
  }
}

const globalChecks: OrgRule[] = [
  ...survivorRules,
  // Org deletion and its lifecycle hooks enqueue detached work. Its owner must disposition
  // a failure or confirm delivery before removing the last record of that obligation.
  {
    table: "outbox",
    order: "id",
    predicate: `org_id IS NULL AND (
      (queue = 'cap-kernel-maintenance' AND job_name = 'stop-deleted-org' AND data->>'orgId' = (SELECT id FROM subject))
      OR (queue = 'cap-kernel-lifecycle' AND job_name = 'lifecycle'
        AND data->>'mount' IN ('org.member_removed', 'agent.deleted', 'org.deleted')
        AND data->'payload'->>'orgId' = (SELECT id FROM subject))
    )`,
  },
];
function globalBlocker(db: KernelSchemaDb, orgId: string) {
  // org-filter: deployment-wide read checks FK survivors and detached jobs
  return asPlatform("check org erasure dependencies", () =>
    firstRemaining(db, orgId, globalChecks),
  );
}

const unsettled: OrgRule[] = [
  {
    table: "outbox",
    order: "id",
    predicate:
      "org_id = (SELECT id FROM subject) AND (queue = 'cap-kernel-usage-report' OR (dead_at IS NULL AND job_name <> 'data-erasure'))",
  },
  {
    table: "retention_work",
    order: "id",
    predicate: "org_id = (SELECT id FROM subject) AND state <> 'done'",
  },
];

// Lock the stable key-ordered page first. A fresh statement sees children committed by the last
// key-share lock holder. The parent's FOR UPDATE prevents new FK references until commit.
async function mutate(db: KernelSchemaDb, orgId: string, rule: OrgRule): Promise<Result> {
  const relation = tableName(rule);
  const { rows } = await sql<{ address: string }>`
    WITH subject AS (SELECT ${orgId}::text AS id)
    SELECT ctid::text AS address FROM ${relation} WHERE ${sql.raw(rule.predicate)}
      ORDER BY ${sql.raw(rule.order)} LIMIT ${PURGE_BATCH_SIZE} FOR UPDATE
  `.execute(db);
  if (!rows.length) return done;
  const addresses = rows.map((r) => r.address);
  const references = childReferences[rule.table] ?? [];
  if (references.length) {
    const conditions = references.map(
      ([table, join]) => sql`EXISTS (
      SELECT FROM ${relation} parent JOIN ${sql.id("capybara", table)} child ON ${sql.raw(join)}
        WHERE parent.ctid = ANY(${addresses}::tid[])
    )`,
    );
    // org-filter: deployment-wide FK check for references to the locked page from any org
    const check = await asPlatform("check incoming references to locked erasure page", () =>
      sql<{ blocked: boolean }>`SELECT ${sql.join(conditions, sql` OR `)} AS blocked`.execute(db),
    );
    if (check.rows[0]?.blocked) return { removed: 0, blocked: rule.table };
  }
  let change = sql`DELETE FROM ${relation}`;
  if (rule.table === "sessions") change = sql`UPDATE ${relation} SET current_org_id = NULL`;
  if (rule.table === "accounts") change = sql`UPDATE ${relation} SET last_org_id = NULL`;
  const result = await sql<DiscardRow>`
    WITH subject AS (SELECT ${orgId}::text AS id)
    ${change} WHERE ctid = ANY(${addresses}::tid[]) AND (${sql.raw(rule.predicate)})
    ${debtProjection(rule.table)}
  `.execute(db);
  const removed = Number(result.numAffectedRows);
  await auditDebtDiscard(db, orgId, "org", rule.table, result.rows);
  return { removed };
}

/** Run in the worker's fenced transaction, only after it verifies required asset dispositions. */
export async function eraseOrgBatch(
  db: KernelSchemaDb,
  orgId: string,
  phase: "rows" | "late",
): Promise<Result> {
  const blocked = await preflight(db, orgId);
  if (blocked) return { removed: 0, blocked };
  const global = await globalBlocker(db, orgId);
  if (global) return { removed: 0, blocked: global.table };
  const pending = await firstRemaining(db, orgId, [
    ...unsettled,
    ...delegatedRules,
    ...(phase === "late" ? rowRules : []),
  ]);
  if (phase === "rows" && pending?.table === "sandbox_operation_intents") {
    const removed = await discardJournalBatch(db, orgId, { scope: "org" }, PURGE_BATCH_SIZE);
    if (removed) return { removed };
  }
  if (pending) return { removed: 0, blocked: pending.table };
  if (phase === "rows") {
    const removed = await redactBrowserKillOrg(db, orgId);
    if (removed > 0) return { removed };
  }
  const next = await firstRemaining(db, orgId, phase === "rows" ? rowRules : lateRules);
  // Whole decisions in verified pages under device then decision locks, never the generic path.
  if (next?.table === "device_relogin") return purgeReloginPage(db, orgId, null);
  return next ? mutate(db, orgId, next) : done;
}

/** Re-run inside the transaction that removes the org and scrubs its independent receipt. */
export async function orgResidual(db: KernelSchemaDb, orgId: string): Promise<string | undefined> {
  const blocked = await preflight(db, orgId);
  if (blocked) return blocked;
  const global = await globalBlocker(db, orgId);
  if (global) return global.table;
  if (await browserKillOrgReference(db, orgId)) return "extension_kill_exposures";
  return (
    await firstRemaining(db, orgId, [
      anonymousAccountRule,
      ...unsettled,
      ...delegatedRules,
      ...rowRules,
      ...lateRules,
    ])
  )?.table;
}
