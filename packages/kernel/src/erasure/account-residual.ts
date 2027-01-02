import { sql } from "kysely";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { asPlatform, currentScope } from "../infra/database/org-scope.js";
import { browserKillAccountReference } from "./browser-kill-reports.js";
import { orgCatalogDrift } from "./org-catalog.js";
import type { OrgTable } from "./org-rules.js";
import { reloginAccountResidual } from "./relogin.js";
import { restartHistory } from "./restart-history.js";

// Static, read-only verification, including detached keys and all three FK delete actions.
// A reference with no implemented disposition leaves the account and receipt intact.
const direct: readonly [OrgTable, string][] = [
  ["account_avatar_uploads", "account_id"],
  ["account_initial_passwords", "account_id recipient_account_id"],
  ["agent_members", "account_id"],
  ["agent_versions", "created_by"],
  ["agents", "owner_account_id"],
  ["api_tokens", "account_id created_by"],
  ["approvals", "decided_by requested_for"],
  ["attachments", "account_id"],
  ["audit_events", "actor_account_id"],
  ["automation_acceptance", "account_id"],
  ["automation_offers", "account_id"],
  ["automations", "account_id paused_by"],
  ["background_tasks", "trigger_account_id cancel_requested_by"],
  ["catalog_item_org_switches", "updated_by"],
  ["catalog_item_versions", "imported_by"],
  ["catalog_items", "created_by"],
  ["catalog_org_grants", "granted_by"],
  ["catalog_requests", "decided_by org_decided_by requested_by"],
  ["channel_connections", "created_by"],
  ["channel_deliveries", "pending_thread_account_id"],
  ["channel_threads", "account_id"],
  ["client_build_loads", "account_id"],
  ["component_org_switches", "updated_by"],
  ["connector_tool_account_policies", "account_id"],
  ["connectors", "created_by"],
  ["conversation_device_directories", "granted_by"],
  ["conversation_local_read_slots", "account_id"],
  ["conversation_output_reads", "account_id"],
  ["conversation_queue", "account_id"],
  ["conversations", "account_id"],
  ["deployment_settings", "updated_by"],
  ["device_defaults", "account_id"],
  ["device_delegations", "account_id"],
  ["device_enrollment_debts", "account_id"],
  ...restartHistory.map(([table]): [OrgTable, string] => [table, "account_id"]),
  ["device_machines", "account_id"],
  ["device_host_decisions", "account_id"],
  ["device_local_launches", "account_id"],
  ["device_service_placements", "account_id"],
  ["device_owner_consents", "account_id"],
  ["device_person_modes", "account_id"],
  ["device_work_bindings", "account_id"],
  ["device_service_access_events", "account_id"],
  ["device_service_access_minutes", "account_id"],
  ["device_service_network_history", "account_id"],
  ["device_service_networks", "account_id"],
  ["device_private_hosts", "granted_by"],
  ["device_projects", "created_by"],
  ["devices", "owner_account_id"],
  ["directory_exclusions", "account_id created_by"],
  ["eval_cases", "added_by"],
  ["eval_results", "labeled_by claimed_by"],
  ["eval_runs", "created_by"],
  ["eval_sets", "created_by"],
  ["device_e2b_template_builds", "requested_by"],
  ["extension_data_purges", "requested_by"],
  ["extension_deployment_configs", "updated_by"],
  ["extension_install_attempts", "reviewer"],
  ["extension_installs", "installed_by updated_by"],
  ["extension_org_configs", "updated_by"],
  ["extension_org_overrides", "created_by updated_by"],
  ["extension_packages", "uploaded_by"],
  ["extension_revision_grants", "approved_by state_changed_by"],
  ["file_shares", "created_by revoked_by"],
  ["files", "account_id"],
  ["identities", "account_id"],
  ["inbox_items", "account_id"],
  ["invitations", "accepted_by created_by"],
  ["local_passwords", "account_id"],
  ["marketplaces", "created_by"],
  ["memberships", "account_id"],
  ["model_budget_member_usage", "account_id"],
  ["model_disabled", "disabled_by"],
  ["model_prices", "updated_by"],
  ["model_purpose_mappings", "updated_by"],
  ["org_anonymous_accounts", "account_id"],
  ["org_extension_point_defaults", "updated_by"],
  ["org_git_push_denials", "updated_by"],
  ["org_network_allowances", "created_by"],
  ["org_notices", "dismissed_by"],
  ["org_tool_policies", "updated_by"],
  ["orgs", "created_by"],
  ["permission_call_grants", "account_id decided_by"],
  ["platform_agent_template_versions", "created_by"],
  ["platform_notices", "dismissed_by"],
  ["platform_sealed_inputs", "recipient_account_id"],
  ["platform_sealed_reveals", "recipient_account_id"],
  ["platform_skill_versions", "created_by"],
  ["platform_theme_versions", "created_by"],
  ["plugin_import_staging", "created_by"],
  ["plugin_installs", "installed_by"],
  ["push_preferences", "account_id"],
  ["push_registrations", "account_id"],
  ["questions", "answered_by"],
  ["runs", "trigger_account_id"],
  ["sandbox_operation_intents", "account_id"],
  ["sessions", "account_id"],
  ["sidebar_pins", "account_id"],
  ["skill_change_requests", "decided_by requested_by_account"],
  ["skill_versions", "created_by"],
  ["skills", "created_by maintainer_account_id"],
  ["tool_grants", "account_id"],
  ["trigger_cause_handles", "cause_account_id"],
  ["trigger_events", "cause_account_id"],
];
export async function accountResidual(
  db: KernelSchemaDb,
  accountId: string,
  anonymousOrgId?: string,
): Promise<string | undefined> {
  if (currentScope()?.kind !== "platform") return "account-scope";
  const drift = await orgCatalogDrift(db);
  if (drift) return drift;
  if (await browserKillAccountReference(db, accountId)) {
    return "account-reference-extension_kill_exposures";
  }
  const relogin = await reloginAccountResidual(db, accountId);
  if (relogin) return relogin;
  for (const [table, fields] of direct) {
    const comparisons = fields.split(" ").map((field) => sql`${sql.id(field)} = ${accountId}`);
    if (table === "conversations")
      comparisons.push(sql`local_title_candidate->>'accountId' = ${accountId}`);
    const otherAnonymousOrg =
      table === "org_anonymous_accounts" && anonymousOrgId !== undefined
        ? sql`AND org_id <> ${anonymousOrgId}`
        : sql``;
    const result = await sql`SELECT FROM ${sql.id("capybara", table)}
      WHERE (${sql.join(comparisons, sql` OR `)}) ${otherAnonymousOrg} LIMIT 1`.execute(db);
    if (result.rows.length) return `account-reference-${table}`;
  }
  // org-filter: deployment-wide check of per-user credential keys before removing the account
  const credentials = await asPlatform("verify all account credential keys", () =>
    sql`SELECT FROM capybara.secrets WHERE namespace='kernel'
    AND left(key,16)='credentials:app:' AND right(key,length(${accountId}::text)+6)=':user:' || ${accountId}::text LIMIT 1`.execute(
      db,
    ),
  );
  return credentials.rows.length ? "account-reference-secrets" : undefined;
}

export interface HistoryKey {
  conversationId: string;
  seq: string;
}
export interface HistoryCursor {
  end: HistoryKey;
  after?: HistoryKey | undefined;
}

const HISTORY_PAGE_SIZE = 1024;

/** Appended history owned by other people is immutable and only affects the receipt. */
export async function accountHistoryPage(
  db: KernelSchemaDb,
  accountId: string,
  cursor?: HistoryCursor,
): Promise<{ hit: boolean; next?: HistoryCursor }> {
  // org-filter: deployment-wide upper bound for the append-only history pass.
  const end =
    cursor?.end ??
    (await asPlatform("set the history pass high-water mark", () =>
      db
        .selectFrom("conversation_events")
        .select(["conversation_id as conversationId", "seq"])
        .orderBy("conversation_id", "desc")
        .orderBy("seq", "desc")
        .limit(1)
        .executeTakeFirst(),
    ));
  if (!end) return { hit: false };
  const after = cursor?.after;
  const lower = after
    ? sql`AND (conversation_id, seq) > (${after.conversationId}, ${after.seq}::bigint)`
    : sql``;
  // org-filter: deployment-wide reporting of a scope boundary in surviving append-only history.
  const page = await asPlatform("look for mentions in surviving conversation history", () =>
    sql<HistoryKey & { hit: boolean }>`
    WITH page AS MATERIALIZED (
      SELECT conversation_id, seq, payload FROM capybara.conversation_events
      WHERE (conversation_id, seq) <= (${end.conversationId}, ${end.seq}::bigint) ${lower}
      ORDER BY conversation_id, seq LIMIT ${HISTORY_PAGE_SIZE}
    )
    SELECT conversation_id AS "conversationId", seq,
      jsonb_path_exists(payload, '$.** ? (@ == $account)',
        jsonb_build_object('account', ${accountId}::text)) AS hit
    FROM page ORDER BY conversation_id, seq`.execute(db),
  );
  if (page.rows.some(({ hit }) => hit)) return { hit: true };
  const last = page.rows.at(-1);
  if (page.rows.length < HISTORY_PAGE_SIZE || !last) return { hit: false };
  return {
    hit: false,
    next: { end, after: { conversationId: last.conversationId, seq: last.seq } },
  };
}
