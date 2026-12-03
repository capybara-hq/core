import { sql } from "kysely";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { asPlatform, currentScope } from "../infra/database/org-scope.js";
import { orgCatalogDrift } from "./org-catalog.js";
import type { OrgTable } from "./org-rules.js";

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
  ["component_org_switches", "updated_by"],
  ["connector_tool_account_policies", "account_id"],
  ["connectors", "created_by"],
  ["conversation_queue", "account_id"],
  ["conversations", "account_id"],
  ["deployment_settings", "updated_by"],
  ["device_defaults", "account_id"],
  ["device_machines", "account_id"],
  ["device_projects", "created_by"],
  ["devices", "owner_account_id"],
  ["directory_exclusions", "account_id created_by"],
  ["eval_cases", "added_by"],
  ["eval_results", "labeled_by claimed_by"],
  ["eval_runs", "created_by"],
  ["eval_sets", "created_by"],
  ["extension_deployment_configs", "updated_by"],
  ["extension_installs", "installed_by updated_by"],
  ["extension_org_configs", "updated_by"],
  ["extension_org_overrides", "created_by updated_by"],
  ["extension_packages", "uploaded_by"],
  ["extension_permission_snapshots", "approved_by"],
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
  ["skill_change_requests", "decided_by requested_by_account"],
  ["skill_versions", "created_by"],
  ["skills", "created_by maintainer_account_id"],
  ["tool_grants", "account_id"],
  ["trigger_cause_handles", "cause_account_id"],
  ["trigger_events", "cause_account_id"],
];
// Source fields include typed data embedded in otherwise shared artifacts. An exact account ID
// in an unknown shape is a blocker, leaving human prose, records and counters untouched.
const structured: readonly [OrgTable, string][] = [
  ["agent_template_versions", "definition"],
  ["agent_versions", "definition"],
  ["agents", "profile_avatar profile_quick_actions"],
  ["approvals", "input summary detail"],
  ["audit_events", "detail target"],
  ["automation_conversations", "subject_id"],
  ["automation_runs", "missing_grants trigger_key"],
  ["automations", "trigger chat model principal"],
  ["background_tasks", "network_authority execution_ref"],
  ["bootstrap_run_started", "extra_plugins"],
  ["bootstrap_runs", "results"],
  ["catalog_item_versions", "files manifest source_detail translation"],
  ["catalog_items", "display_name"],
  ["catalog_requests", "pending_keys detail"],
  ["channel_card_messages", "target"],
  ["channel_connections", "config guide_ack"],
  ["channel_deliveries", "target"],
  ["connector_tools", "spec pending_spec"],
  ["connectors", "endpoint auth template_tool_policies guide_ack git_hosts"],
  ["conversation_events", "payload"],
  ["conversation_queue", "content attachments files model skill schedule automation_event"],
  ["conversations", "selection permission_consent subject"],
  ["deployment_settings", "value"],
  [
    "device_instances",
    "fs_handle handle prev_handle instance_limits permission_runtime_identity permission_roots",
  ],
  ["device_permission_reports", "report"],
  ["devices", "network_hosts report"],
  ["eval_cases", "snapshot plan_step plan_run base_model"],
  ["eval_results", "baseline candidate diff judge error"],
  ["eval_runs", "candidate error estimate"],
  ["extension_client_builds", "integrity sizes"],
  ["extension_client_reports", "last_message"],
  ["extension_deployment_configs", "config"],
  ["extension_org_overrides", "config"],
  ["extension_packages", "section display_name"],
  ["extension_permission_snapshots", "permissions"],
  ["extension_replica_status", "detail"],
  ["identities", "profile"],
  ["inbox_items", "actions detail title_localized body_localized link dedupe_key"],
  ["marketplace_entries", "entry claude"],
  ["marketplaces", "mirrors skipped"],
  ["model_prices", "cache_write_per_mtok_by_ttl"],
  ["model_purpose_mappings", "params"],
  ["model_usage", "cache_write_by_ttl price_snapshot"],
  ["org_notices", "detail"],
  ["orgs", "settings"],
  ["outbox", "data"],
  ["permission_call_grants", "expansion escalation"],
  ["permission_config_publication", "projection"],
  ["platform_agent_template_versions", "definition"],
  ["platform_connector_templates", "file"],
  ["platform_notices", "detail"],
  ["platform_skill_versions", "manifest"],
  ["platform_theme_versions", "definition"],
  ["plugin_import_staging", "review source manifest"],
  ["plugin_installs", "error upgrade"],
  ["questions", "spec answer"],
  [
    "sandbox_operation_intents",
    "granted_hosts input scope epochs result execution_grants execution_ref",
  ],
  ["skill_change_requests", "proposed_version"],
  ["skill_versions", "manifest"],
  ["tool_specs", "spec spec_text"],
  ["trigger_events", "subject facts audience"],
];
// Check surviving typed identity snapshots while the source login, external ID and token IDs
// are still available. Never use a display name or an unpaired provider ID as a selector.
export async function accountSelectorResidual(
  db: KernelSchemaDb,
  accountId: string,
): Promise<string | undefined> {
  if (currentScope()?.kind !== "platform") return "account-scope";
  const source = await sql`SELECT FROM capybara.accounts WHERE id=${accountId} AND email IS NOT NULL
    UNION ALL SELECT FROM capybara.identities WHERE account_id=${accountId}
    UNION ALL SELECT FROM capybara.api_tokens WHERE org_id IS NULL AND kind='personal' AND account_id=${accountId} LIMIT 1`.execute(
    db,
  );
  if (!source.rows.length) return;
  for (const [table, fields] of structured) {
    const names = fields.split(" ").map((field) => sql.id("t", field));
    const omit = table === "identities" ? sql`t.account_id<>${accountId}` : sql`true`;
    const data = sql`jsonb_build_array(${sql.join(names)})`;
    const hit = await sql`SELECT FROM ${sql.id("capybara", table)} t
      WHERE ${omit} AND (
        EXISTS(SELECT FROM capybara.identities i WHERE i.account_id=${accountId} AND (
          jsonb_path_exists(${data},'$.** ? (@.source == $s && @.externalId == $x)',jsonb_build_object('s',i.source,'x',i.external_id))
          OR (i.source='local' AND jsonb_path_exists(${data},'$.**.login ? (@ == $x)',jsonb_build_object('x',i.external_id)))
          OR (i.email IS NOT NULL AND jsonb_path_exists(${data},'$.**.email ? (@ == $x)',jsonb_build_object('x',i.email)))))
        OR EXISTS(SELECT FROM capybara.accounts a WHERE a.id=${accountId} AND a.email IS NOT NULL AND
          jsonb_path_exists(${data},'$.**.email ? (@ == $x)',jsonb_build_object('x',a.email)))
        OR EXISTS(SELECT FROM capybara.api_tokens p WHERE p.org_id IS NULL AND p.kind='personal' AND p.account_id=${accountId}
          AND jsonb_path_exists(${data},'$.** ? (@ == $x)',jsonb_build_object('x',p.id)))
      ) LIMIT 1`.execute(db);
    if (hit.rows.length) return `account-identity-${table}`;
  }
}

export async function accountResidual(
  db: KernelSchemaDb,
  accountId: string,
  anonymousOrgId?: string,
): Promise<string | undefined> {
  if (currentScope()?.kind !== "platform") return "account-scope";
  const drift = await orgCatalogDrift(db);
  if (drift) return drift;
  for (const [table, fields] of direct) {
    const comparisons = fields
      .split(" ")
      .map((field) => sql`${sql.id(field)}::text = ${accountId}`);
    const otherAnonymousOrg =
      table === "org_anonymous_accounts" && anonymousOrgId !== undefined
        ? sql`AND org_id <> ${anonymousOrgId}`
        : sql``;
    const result = await sql`SELECT FROM ${sql.id("capybara", table)}
      WHERE (${sql.join(comparisons, sql` OR `)}) ${otherAnonymousOrg} LIMIT 1`.execute(db);
    if (result.rows.length) return `account-reference-${table}`;
  }
  for (const [table, fields] of structured) {
    const checks = fields.split(" ").map(
      (field) => sql`jsonb_path_exists(to_jsonb(${sql.id("t", field)}),
      '$.** ? (@ == $subject)',jsonb_build_object('subject',${accountId}::text))`,
    );
    const result =
      await sql`SELECT FROM ${sql.id("capybara", table)} t WHERE ${sql.join(checks, sql` OR `)} LIMIT 1`.execute(
        db,
      );
    if (result.rows.length) return `account-structured-${table}`;
  }
  const checkpoint = await sql`SELECT FROM capybara.lg_checkpoints WHERE
    position(convert_to(${accountId},'UTF8') in checkpoint)>0 OR position(convert_to(${accountId},'UTF8') in metadata)>0
    UNION ALL SELECT FROM capybara.lg_checkpoint_writes WHERE position(convert_to(${accountId},'UTF8') in value)>0 LIMIT 1`.execute(
    db,
  );
  if (checkpoint.rows.length) return "account-checkpoint";
  // org-filter: deployment-wide check of per-user credential keys before removing the account
  const credentials = await asPlatform("verify all account credential keys", () =>
    sql`SELECT FROM capybara.secrets WHERE namespace='kernel'
    AND left(key,16)='credentials:app:' AND right(key,length(${accountId}::text)+6)=':user:' || ${accountId}::text LIMIT 1`.execute(
      db,
    ),
  );
  return credentials.rows.length
    ? "account-reference-secrets"
    : accountSelectorResidual(db, accountId);
}
