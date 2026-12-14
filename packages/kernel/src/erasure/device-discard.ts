import { sql } from "kysely";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { audit } from "../identity/audit.js";
import { asPlatform } from "../infra/database/org-scope.js";
import { orgCatalogDrift } from "./org-catalog.js";

export type DiscardRow = { discarded: boolean };
type Scope = "account" | "org";

// Evaluate the evidence on the exact locked rows being deleted. A receipt that arrived
// before the deletion wins. No erasure path writes a stop or acknowledgement.
export function debtProjection(table: string) {
  switch (table) {
    case "device_work_bindings":
      return sql`RETURNING status <> 'stopped' AS discarded`;
    case "device_private_hosts":
      return sql`RETURNING revoked_at IS NOT NULL AND kill_acked_at IS NULL AS discarded`;
    case "device_host_services":
      return sql`RETURNING stop_owed_at IS NOT NULL AS discarded`;
    case "device_machines":
      return sql`RETURNING legacy_settlement_fence IS NOT NULL AS discarded`;
    case "device_enrollment_debts":
      return sql`RETURNING true AS discarded`;
    default:
      return sql``;
  }
}

/** Count only, so the audit cannot reintroduce personal data into the erased subject. */
export async function auditDebtDiscard(
  db: KernelSchemaDb,
  orgId: string,
  scope: Scope,
  table: string,
  rows: readonly DiscardRow[],
) {
  const count = rows.filter((row) => row.discarded).length;
  if (count)
    await audit(db, {
      orgId,
      action: "device.enrollment_debt_discarded",
      detail: { reason: "terminal_erasure", scope, table, count },
    });
}

type Target =
  | { scope: "org" }
  | { scope: "account"; deviceId: string; accountId: string }
  | { scope: Scope; conversationId: string; accountId: string };

/** Called under the erasure worker's owner fence or the locked, verified purge leaf.
 * A journal row can outlive both conversations. Never take one from a surviving device. */
export async function discardJournalBatch(
  db: KernelSchemaDb,
  orgId: string,
  target: Target,
  limit: number,
) {
  const leaf = "conversationId" in target ? target.conversationId : undefined;
  const device = "deviceId" in target ? sql`AND d.id=${target.deviceId}` : sql``;
  const account = "accountId" in target ? sql`AND d.owner_account_id=${target.accountId}` : sql``;
  for (const [table, key, owner, root] of [
    ["background_tasks", "id", "trigger_account_id", "sandbox_conversation_id"],
    ["sandbox_operation_intents", "operation_id", "account_id", "root_conversation_id"],
  ] as const) {
    if (!leaf && table === "background_tasks") continue;
    const relation = sql.id("capybara", table);
    const subject = leaf
      ? sql`(w.conversation_id=${leaf} OR w.${sql.id(root)}=${leaf})
      AND NOT EXISTS (SELECT FROM capybara.conversations other
        WHERE other.id IN (w.conversation_id,w.${sql.id(root)})
        AND (other.org_id<>w.org_id OR other.account_id<>w.${sql.id(owner)}))`
      : sql`NOT EXISTS (SELECT FROM capybara.conversations c WHERE c.org_id=w.org_id
        AND c.id IN (w.conversation_id,w.${sql.id(root)}))`;
    const result = await sql<DiscardRow>`WITH page AS (
      SELECT w.ctid FROM ${relation} w JOIN capybara.devices d
        ON d.id=w.device_id AND d.org_id=w.org_id AND d.owner_account_id=w.${sql.id(owner)}
      WHERE w.org_id=${orgId} AND d.org_id=${orgId} AND ${subject} ${device} ${account}
      ORDER BY w.${sql.id(key)} LIMIT ${limit} FOR UPDATE OF w
    ) DELETE FROM ${relation} w USING page WHERE w.ctid=page.ctid RETURNING true AS discarded`.execute(
      db,
    );
    if (result.rows.length) {
      await auditDebtDiscard(db, orgId, target.scope, table, result.rows);
      return result.rows.length;
    }
  }
  return 0;
}

/** Retention normally waits for every stop. Only a tombstoned conversation in the
 * destructive stage of a matching erasure may relinquish its device journal. */
export async function discardErasedConversationWork(
  db: KernelSchemaDb,
  orgId: string,
  id: string,
  limit: number,
): Promise<"blocked" | "more" | "clear"> {
  // org-filter: deployment-wide read of the account receipt, whose org_id is null.
  const { rows } = await asPlatform("Verify erasure of the locked conversation owner", () =>
    sql<{ account_id: string; scope: Scope }>`
    SELECT c.account_id,r.kind AS scope FROM capybara.conversations c
    JOIN capybara.accounts a ON a.id=c.account_id
    JOIN capybara.orgs o ON o.id=c.org_id
    JOIN capybara.data_erasure_requests r ON
      (r.kind='org' AND r.org_id=o.id AND r.target_id=o.id AND r.stage='roots' AND o.deleted_at IS NOT NULL)
      OR (r.kind='account' AND r.org_id IS NULL AND r.target_id=a.id AND r.stage='account-orgs'
          AND a.status='disabled' AND a.erasure_requested)
    WHERE c.org_id=${orgId} AND c.id=${id} AND c.deleted_at <= now() - interval '30 days' LIMIT 1`.execute(
      db,
    ),
  );
  const subject = rows[0];
  if (!subject || (await orgCatalogDrift(db))) return "blocked";
  const accountId = subject.account_id;
  const removed = await discardJournalBatch(
    db,
    orgId,
    { scope: subject.scope, conversationId: id, accountId },
    limit,
  );
  if (removed) return "more";
  // Leave the actual bindings for audited device cleanup. Other owners, live children
  // and unmatched journals still require the ordinary receipt path.
  const remaining = await sql`
    SELECT FROM capybara.background_tasks WHERE org_id=${orgId} AND (conversation_id=${id} OR sandbox_conversation_id=${id})
    UNION ALL SELECT FROM capybara.sandbox_operation_intents WHERE org_id=${orgId} AND (conversation_id=${id} OR root_conversation_id=${id})
    UNION ALL SELECT FROM capybara.device_work_bindings WHERE org_id=${orgId} AND conversation_id=${id} AND account_id<>${accountId}
    UNION ALL SELECT FROM capybara.device_host_decisions h WHERE h.org_id=${orgId} AND h.conversation_id=${id}
      AND (h.account_id<>${accountId} OR NOT EXISTS (SELECT FROM capybara.devices d
        WHERE d.org_id=h.org_id AND d.id=h.device_id AND d.owner_account_id=h.account_id))
    LIMIT 1`.execute(db);
  return remaining.rows.length ? "blocked" : "clear";
}
