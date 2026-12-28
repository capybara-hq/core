import type { KernelDatabase } from "../db/kernel-schema.js";

// Ownership and order follow the reviewed org deletion map. Only literals in this file
// supply identifiers, predicates and ordering to SQL. Catalog inspection can only block.
export type OrgTable = keyof KernelDatabase;
export interface OrgRule {
  table: OrgTable;
  order: string;
  predicate: string;
}
export const directOrg = "org_id = (SELECT id FROM subject)";
function rule(table: OrgTable, order: string, predicate = directOrg): OrgRule {
  return { table, order, predicate };
}

export const epochRule = rule(
  "permission_authority_epochs",
  "kind, id",
  "(kind = 'org' AND id = (SELECT id FROM subject)) OR (kind = 'device' AND id IN (SELECT id FROM capybara.devices WHERE org_id = (SELECT id FROM subject))) OR (kind = 'root' AND id IN (SELECT id FROM capybara.conversations WHERE org_id = (SELECT id FROM subject) AND parent_conversation_id IS NULL))",
);
const ownedRetired = "owner_org_id = (SELECT id FROM subject) AND deleted_at IS NOT NULL";
const ownsCatalogVersion = (table: OrgTable, column: string) =>
  `${column} IN (SELECT id FROM capybara.${table} WHERE ${ownedRetired})`;

export const rowRules: OrgRule[] = [
  rule(
    "agent_members",
    "agent_id, account_id",
    "agent_id IN (SELECT id FROM capybara.agents WHERE org_id = (SELECT id FROM subject))",
  ),
  rule(
    "agent_template_versions",
    "template_id, version",
    "template_id IN (SELECT id FROM capybara.agent_templates WHERE org_id = (SELECT id FROM subject))",
  ),
  rule(
    "agent_versions",
    "agent_id, version",
    "agent_id IN (SELECT id FROM capybara.agents WHERE org_id = (SELECT id FROM subject))",
  ),
  rule("api_tokens", "id"),
  rule("automation_acceptance", "org_id, account_id, source"),
  rule("automation_conversations", "automation_id, subject_kind, subject_id"),
  rule("automation_event_deliveries", "automation_id, event_id"),
  rule(
    "automation_grants",
    "automation_id, tool_key",
    "automation_id IN (SELECT id FROM capybara.automations WHERE org_id = (SELECT id FROM subject))",
  ),
  rule("automation_offers", "id"),
  rule("automation_runs", "id"),
  rule("catalog_item_org_switches", "item_id, org_id"),
  rule("catalog_item_scope_orgs", "item_id, org_id"),
  rule("catalog_org_grants", "item_id, org_id"),
  rule("catalog_requests", "id"),
  rule(
    "channel_card_messages",
    "conversation_id, connection_id, card_kind, card_id",
    "connection_id IN (SELECT id FROM capybara.channel_connections WHERE org_id = (SELECT id FROM subject))",
  ),
  rule(
    "channel_deliveries",
    "conversation_id",
    "connection_id IN (SELECT id FROM capybara.channel_connections WHERE org_id = (SELECT id FROM subject))",
  ),
  rule(
    "channel_threads",
    "id",
    "connection_id IN (SELECT id FROM capybara.channel_connections WHERE org_id = (SELECT id FROM subject))",
  ),
  rule("component_org_switches", "kind, component_id, org_id"),
  rule("component_scope_orgs", "kind, component_id, org_id"),
  rule("connector_tool_account_policies", "connector_id, account_id, tool_name"),
  rule(
    "connector_tools",
    "connector_id, name",
    "connector_id IN (SELECT id FROM capybara.connectors WHERE org_id = (SELECT id FROM subject))",
  ),
  // Replacement decisions, before the devices and machines that prove their owner. Their page
  // helper deletes them (`purgeReloginPage`), never the generic mutation.
  rule("device_relogin", "candidate_hash"),
  // Leaves of devices, conversations and approvals: removed before any of their parents.
  rule("conversation_device_directories", "id"),
  rule("device_delegations", "id"),
  rule("device_private_hosts", "id"),
  rule("device_person_modes", "id"),
  rule("device_withdrawals", "id"),
  rule("device_host_decisions", "id"),
  rule("device_local_launches", "conversation_id"),
  rule("device_docker_service_tags", "device_id, tag"),
  rule("device_e2b_tags", "device_id, tag"),
  rule("device_e2b_network", "device_id"),
  rule("device_e2b_inventory_sightings", "allocation_id, sandbox_id"),
  // Only frozen intents get retry deadlines. Live debt remains delegated below.
  rule("device_e2b_backstop", "allocation_id"),
  rule("device_create_intents", "allocation_id"),
  rule("device_provider_stop_evidence", "obligation_id"),
  // Includes the Docker workspace quota and E2B template alias, ID and create timeout.
  rule("device_provider_allocations", "parent_fs_allocation_id NULLS LAST, allocation_id"),
  rule("device_enrollment_debts", "machine_id, id"),
  rule("device_service_placements", "device_id, extension, service"),
  rule("device_owner_consents", "id"),
  rule("device_service_access_events", "device_id, operation_id"),
  rule("device_service_access_minutes", "device_id, minute"),
  rule("device_service_network_history", "device_id, first_revision"),
  rule("device_service_networks", "device_id, service"),
  rule("device_work_dependencies", "binding_id, authority_kind, authority_id"),
  rule("device_work_bindings", "id"),
  rule("directory_exclusions", "org_id, account_id, plugin"),
  rule("directory_sync_state", "org_id, plugin"),
  rule("eval_results", "id"),
  rule("extension_capacity_overrides", "plugin, org_id"),
  rule("extension_client_reports", "plugin, build, org_id, contribution, kind"),
  rule("extension_kill_notification_orgs", "org_id, job_id"),
  rule("extension_lane_demand", "plugin, revision, mode, org_id"),
  rule("extension_org_configs", "plugin, org_id"),
  rule("extension_org_overrides", "plugin, org_id"),
  rule("extension_revision_grant_orgs", "plugin, version, sha512, generation, org_id"),
  rule("extension_usage", "org_id, plugin, hour, counter"),
  rule("file_previewers", "org_id, plugin, previewer_id"),
  rule("inbox_items", "id"),
  rule("invitations", "id"),
  rule("memberships", "org_id, account_id"),
  rule("model_budget_member_usage", "org_id, account_id, period_start, bucket"),
  rule("model_budget_org_usage", "org_id, period_start, bucket, shard"),
  rule("model_disabled", "org_id, provider, model"),
  rule("model_purpose_mappings", "org_id, purpose"),
  rule("org_capability_denials", "org_id, point, extension"),
  rule("org_extension_point_defaults", "org_id, point"),
  rule("org_git_push_denials", "org_id, target"),
  rule("org_network_allowances", "id"),
  rule("org_notices", "id"),
  rule("org_tool_policies", "org_id, tool_key"),
  rule("platform_sealed_reveals", "id"),
  rule(
    "plugin_install_components",
    "install_id, kind, ref",
    "install_id IN (SELECT id FROM capybara.plugin_installs WHERE org_id = (SELECT id FROM subject))",
  ),
  rule("plugin_effect_work", "item_id, org_id"),
  rule("questions", "id"),
  rule("retention_work", "id"),
  rule("secrets", "namespace, org_id, key"),
  rule("skill_change_requests", "id"),
  rule(
    "skill_versions",
    "skill_id, version",
    "skill_id IN (SELECT id FROM capybara.skills WHERE org_id = (SELECT id FROM subject))",
  ),
  rule("tool_grants", "org_id, account_id, agent_id, tool_key"),
  rule("tool_outputs", "id"),
  rule("trigger_cause_handles", "id"),
  rule("agent_templates", "id"),
  rule("automations", "id"),
  rule("channel_connections", "id"),
  rule("eval_cases", "id"),
  rule("plugin_installs", "id"),
  rule("skills", "id"),
  rule("trigger_events", "id"),
  rule("permission_call_grants", "id"),
  rule("approvals", "id"),
  rule("connectors", "id"),
  rule("eval_runs", "id"),
  rule("eval_sets", "id"),
  rule("agents", "id"),
  rule("accounts", "id", "last_org_id = (SELECT id FROM subject)"),
  rule("sessions", "id", "current_org_id = (SELECT id FROM subject)"),
  epochRule,
  rule("device_defaults", "org_id, account_id"),
  // A deleted device's owed host service stops are settled on the device-side guarantee: its
  // revoked machine is closed (4003) or refused (401) and capybara-device stops every host
  // service at that terminal end. The machine revocation is verified before these rows go.
  rule("device_service_events", "device_id, extension, service, seq"),
  rule("device_service_event_cursors", "device_id, extension, service"),
  rule("device_host_services", "device_id, extension, service"),
  rule("device_host_service_starts", "device_id, extension, service"),
  rule(
    "device_generation_high_water",
    "device_id",
    "device_id::text IN (SELECT id FROM capybara.devices WHERE org_id = (SELECT id FROM subject))",
  ),
  rule(
    "device_instance_destructions",
    "device_id, provider, instance_generation",
    "device_id IN (SELECT id FROM capybara.devices WHERE org_id = (SELECT id FROM subject))",
  ),
  rule("device_loopback_grants", "id"),
  rule("device_machines", "id"),
  rule(
    "device_permission_reports",
    "device_id",
    "device_id IN (SELECT id FROM capybara.devices WHERE org_id = (SELECT id FROM subject))",
  ),
  rule(
    "device_projects",
    "device_id, name",
    "device_id IN (SELECT id FROM capybara.devices WHERE org_id = (SELECT id FROM subject))",
  ),
  rule("device_site_grants", "id"),
  rule("devices", "id"),
  rule("plugin_import_staging", "id"),
  rule(
    "platform_agent_template_versions",
    "template_id, version",
    ownsCatalogVersion("platform_agent_templates", "template_id"),
  ),
  rule(
    "platform_skill_versions",
    "skill_id, version",
    ownsCatalogVersion("platform_skills", "skill_id"),
  ),
  rule(
    "platform_theme_versions",
    "theme_id, version",
    ownsCatalogVersion("platform_themes", "theme_id"),
  ),
  rule("platform_agent_templates", "id", ownedRetired),
  rule("platform_connector_templates", "id", ownedRetired),
  rule("platform_skills", "id", ownedRetired),
  rule("platform_themes", "id", ownedRetired),
  rule(
    "catalog_dependency_edges",
    "item_id, dependency_name, template_id",
    ownsCatalogVersion("catalog_items", "item_id"),
  ),
  rule("catalog_item_versions", "item_id, version", ownsCatalogVersion("catalog_items", "item_id")),
  rule("catalog_items", "id", ownedRetired),
];
export const anonymousAccountRule = rule("org_anonymous_accounts", "org_id");
export const lateRules = [
  // Written by triggers while the earlier rules delete conversations, devices and grants.
  rule("device_listing_changes", "org_id, kind, key"),
  rule("extension_effect_receipts", "org_id, plugin, kind, effect_key"),
  rule("retention_coverage", "org_id"),
  rule("audit_events", "id"),
  rule("outbox", "id"),
  rule("org_data_keys", "org_id"),
];
// These records belong to separate phases that verify external effects or preserve shared data.
export const delegatedRules = [
  // Only the staging owner can release live debt. The completed clock stays
  // until the org row itself goes so a retried batch cannot buy another pass.
  rule("device_erasure_passes", "org_id", `${directOrg} AND phase <> 'complete'`),
  rule(
    "device_create_intents",
    "allocation_id",
    `${directOrg} AND phase IN ('pending','identified')`,
  ),
  rule("model_usage", "id"),
  rule(
    "account_initial_passwords",
    "account_id",
    "conversation_id IN (SELECT id FROM capybara.conversations WHERE org_id = (SELECT id FROM subject))",
  ),
  rule("attachments", "id"),
  rule("background_tasks", "id"),
  rule("blobs", "id"),
  rule("catalog_items", "id", "owner_org_id = (SELECT id FROM subject) AND deleted_at IS NULL"),
  rule(
    "conversation_events",
    "conversation_id, seq",
    "org_id = (SELECT id FROM subject) OR conversation_id IN (SELECT id FROM capybara.conversations WHERE org_id = (SELECT id FROM subject))",
  ),
  rule("conversation_files", "conversation_id, file_id"),
  rule(
    "conversation_queue",
    "id",
    "conversation_id IN (SELECT id FROM capybara.conversations WHERE org_id = (SELECT id FROM subject))",
  ),
  rule(
    "conversation_tool_grants",
    "conversation_id, tool_key",
    "conversation_id IN (SELECT id FROM capybara.conversations WHERE org_id = (SELECT id FROM subject))",
  ),
  rule("conversations", "id"),
  rule("device_conversation_notices", "id"),
  rule("device_instances", "device_id"),
  rule("file_shares", "id"),
  rule("files", "id"),
  rule(
    "lg_checkpoint_writes",
    "thread_id, checkpoint_ns, checkpoint_id, task_id, idx",
    "thread_id IN (SELECT r.id FROM capybara.runs r JOIN capybara.conversations c ON c.id = r.conversation_id WHERE c.org_id = (SELECT id FROM subject))",
  ),
  rule(
    "lg_checkpoints",
    "thread_id, checkpoint_ns, checkpoint_id",
    "thread_id IN (SELECT r.id FROM capybara.runs r JOIN capybara.conversations c ON c.id = r.conversation_id WHERE c.org_id = (SELECT id FROM subject))",
  ),
  rule(
    "platform_agent_templates",
    "id",
    "owner_org_id = (SELECT id FROM subject) AND deleted_at IS NULL",
  ),
  rule(
    "platform_connector_templates",
    "id",
    "owner_org_id = (SELECT id FROM subject) AND deleted_at IS NULL",
  ),
  rule(
    "platform_sealed_inputs",
    "approval_id",
    "conversation_id IN (SELECT id FROM capybara.conversations WHERE org_id = (SELECT id FROM subject))",
  ),
  rule("platform_skills", "id", "owner_org_id = (SELECT id FROM subject) AND deleted_at IS NULL"),
  rule("platform_themes", "id", "owner_org_id = (SELECT id FROM subject) AND deleted_at IS NULL"),
  rule(
    "runs",
    "id",
    "conversation_id IN (SELECT id FROM capybara.conversations WHERE org_id = (SELECT id FROM subject))",
  ),
  rule("sandbox_operation_intents", "operation_id"),
  rule(
    "sandbox_operation_payload_chunks",
    "operation_id, slot, sequence",
    "operation_id IN (SELECT operation_id FROM capybara.sandbox_operation_intents WHERE org_id = (SELECT id FROM subject))",
  ),
  rule(
    "subagent_dispatches",
    "parent_run_id, parent_call_id",
    "parent_conversation_id IN (SELECT id FROM capybara.conversations WHERE org_id = (SELECT id FROM subject)) OR child_conversation_id IN (SELECT id FROM capybara.conversations WHERE org_id = (SELECT id FROM subject))",
  ),
  rule("usage_report_obligations", "org_id, job_id"),
];
// A matching child may belong to a survivor. Check every incoming FK before removing its parent,
// including SET NULL and CASCADE, so a batch cannot change an unselected row.
export const childReferences: Partial<Record<OrgTable, ReadonlyArray<[OrgTable, string]>>> = {
  platform_agent_templates: [
    ["agent_templates", "child.platform_template_id = parent.id"],
    ["platform_agent_template_versions", "child.template_id = parent.id"],
  ],
  platform_connector_templates: [["connectors", "child.platform_template_id = parent.id"]],
  platform_skills: [
    ["skills", "child.platform_skill_id = parent.id"],
    ["platform_skill_versions", "child.skill_id = parent.id"],
  ],
  platform_themes: [["platform_theme_versions", "child.theme_id = parent.id"]],
  catalog_items: [
    [
      "catalog_dependency_edges",
      "child.item_id = parent.id OR child.dependency_item_id = parent.id",
    ],
    ["catalog_item_org_switches", "child.item_id = parent.id"],
    ["catalog_item_scope_orgs", "child.item_id = parent.id"],
    ["catalog_item_versions", "child.item_id = parent.id"],
    ["catalog_org_grants", "child.item_id = parent.id"],
    ["catalog_requests", "child.item_id = parent.id"],
    ["connectors", "child.catalog_item_id = parent.id"],
    ["extension_catalog_sources", "child.item_id = parent.id"],
    ["extension_installs", "child.catalog_item_id = parent.id"],
    ["platform_agent_templates", "child.catalog_item_id = parent.id"],
    ["platform_connector_templates", "child.catalog_item_id = parent.id"],
    ["platform_skills", "child.catalog_item_id = parent.id"],
    ["platform_themes", "child.catalog_item_id = parent.id"],
    ["plugin_installs", "child.item_id = parent.id"],
    ["plugin_effect_work", "child.item_id = parent.id"],
    ["skill_versions", "child.catalog_item_id = parent.id"],
    ["skills", "child.catalog_item_id = parent.id"],
  ],
  device_service_access_minutes: [
    [
      "device_service_access_events",
      "child.org_id = parent.org_id AND child.device_id = parent.device_id AND child.minute = parent.minute",
    ],
  ],
  devices: [
    ["conversations", "child.device_id = parent.id"],
    ["automations", "child.device_id = parent.id"],
    ["device_conversation_notices", "child.device_id = parent.id"],
    ["device_defaults", "child.device_id = parent.id"],
    ["device_delegations", "child.device_id = parent.id"],
    ["device_host_services", "child.device_id = parent.id"],
    ["device_host_service_starts", "child.device_id = parent.id"],
    ["device_loopback_grants", "child.device_id = parent.id"],
    ["device_machines", "child.device_id = parent.id"],
    ["device_private_hosts", "child.device_id = parent.id"],
    ["conversation_device_directories", "child.device_id = parent.id"],
    ["device_projects", "child.device_id = parent.id"],
    ["device_service_event_cursors", "child.device_id = parent.id"],
    ["device_service_events", "child.device_id = parent.id"],
    ["device_site_grants", "child.device_id = parent.id"],
    ["device_host_decisions", "child.device_id = parent.id"],
    ["device_local_launches", "child.device_id = parent.id"],
    ["device_docker_service_tags", "child.device_id = parent.id"],
    ["device_provider_stop_evidence", "child.device_id = parent.id"],
    ["device_provider_allocations", "child.device_id = parent.id"],
    ["device_enrollment_debts", "child.device_id = parent.id"],
    ["device_service_placements", "child.device_id = parent.id"],
    ["device_owner_consents", "child.device_id = parent.id"],
    ["device_person_modes", "child.device_id = parent.id"],
    ["device_service_access_events", "child.device_id = parent.id"],
    ["device_service_access_minutes", "child.device_id = parent.id"],
    ["device_service_network_history", "child.device_id = parent.id"],
    ["device_service_networks", "child.device_id = parent.id"],
    ["device_work_bindings", "child.device_id = parent.id"],
    ["device_relogin", "child.device_id = parent.id"],
  ],
  agent_templates: [["agent_template_versions", "child.template_id = parent.id"]],
  agents: [
    ["agent_members", "child.agent_id = parent.id"],
    ["agent_versions", "child.agent_id = parent.id"],
    ["catalog_requests", "child.agent_id = parent.id"],
    ["channel_connections", "child.agent_id = parent.id"],
    ["conversations", "child.agent_id = parent.id"],
    ["eval_sets", "child.agent_id = parent.id"],
    ["skill_change_requests", "child.agent_id = parent.id"],
    ["skills", "child.origin_agent_id = parent.id"],
    ["skills", "child.agent_id = parent.id"],
    ["tool_grants", "child.agent_id = parent.id"],
  ],
  approvals: [
    ["conversation_device_directories", "child.approval_id = parent.id"],
    ["device_loopback_grants", "child.approval_id = parent.id"],
    ["device_private_hosts", "child.approval_id = parent.id"],
    ["device_site_grants", "child.approval_id = parent.id"],
    ["permission_call_grants", "child.approval_id = parent.id"],
    ["platform_sealed_inputs", "child.approval_id = parent.id"],
  ],
  automations: [
    ["automation_conversations", "child.automation_id = parent.id"],
    ["automation_event_deliveries", "child.automation_id = parent.id"],
    ["automation_grants", "child.automation_id = parent.id"],
    ["automation_runs", "child.automation_id = parent.id"],
    ["device_delegations", "child.org_id = parent.org_id AND child.task_id = parent.id"],
  ],
  channel_connections: [
    ["channel_card_messages", "child.connection_id = parent.id"],
    ["channel_deliveries", "child.connection_id = parent.id"],
    ["channel_threads", "child.connection_id = parent.id"],
  ],
  connectors: [
    ["approvals", "child.connector_id = parent.id"],
    ["connector_tool_account_policies", "child.connector_id = parent.id"],
    ["connector_tools", "child.connector_id = parent.id"],
  ],
  eval_cases: [["eval_results", "child.case_id = parent.id"]],
  eval_runs: [
    ["conversations", "child.eval_run_id = parent.id"],
    ["eval_results", "child.run_id = parent.id"],
  ],
  eval_sets: [
    ["eval_cases", "child.set_id = parent.id"],
    ["eval_runs", "child.set_id = parent.id"],
  ],
  device_work_bindings: [
    ["device_work_dependencies", "child.org_id = parent.org_id AND child.binding_id = parent.id"],
  ],
  device_machines: [
    ["device_enrollment_debts", "child.org_id = parent.org_id AND child.machine_id = parent.id"],
    ["device_work_bindings", "child.org_id = parent.org_id AND child.machine_id = parent.id"],
    ["device_service_placements", "child.org_id = parent.org_id AND child.machine_id = parent.id"],
    ["device_owner_consents", "child.org_id = parent.org_id AND child.machine_id = parent.id"],
    ["device_relogin", "(child.predecessor_id = parent.id OR child.successor_id = parent.id)"],
  ],
  plugin_installs: [["plugin_install_components", "child.install_id = parent.id"]],
  skills: [
    ["skill_change_requests", "child.skill_id = parent.id"],
    ["skill_versions", "child.skill_id = parent.id"],
  ],
  trigger_events: [
    ["automation_event_deliveries", "child.event_id = parent.id"],
    ["automation_offers", "child.event_id = parent.id"],
  ],
};
