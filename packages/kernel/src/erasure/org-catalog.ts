import { sql } from "kysely";
import type { KernelSchemaDb } from "../db/kernel-schema.js";

// PostgreSQL 17 after sidebar_pins. Re-review the ownership map before updating this fingerprint.
// sidebar_pins stores per-member org-scoped sidebar pins (bots and root conversations). Org,
// account, and membership FKs cascade; org rowRules and account erasure batches delete pins before
// memberships, and accountResidual verifies none remain.
// 0330 marks existing org-owned agent rows without adding any ownership references.
// 0234 adds extension_grant_epoch: deployment state with no org or account reference, so it
// needs no erasure rule. 0235 adds extension_revision_grants (approver columns cleared by account
// erasure, deployment scope) and extension_revision_grant_orgs (an org row rule; the org FK
// cascades), plus the install revision columns, their grant foreign key and extension_packages.sha512.
// 0237 adds the handoff inventory and admission refusals, both deployment metadata.
// 0238 adds extension_usage (an org row rule; the org FK cascades) and extension_usage_batches
// (deployment state: flush batch ids with no org or account reference, no erasure rule).
// 0239 adds extension_replica_isolation (deployment state: each replica's supervisor checks and
// placements by plugin and version, no org or account reference, no erasure rule).
// 0240 adds directory_sync_state: org-owned (an org row rule; the org FK cascades), no account
// column; its last_error is the extension's message, erased with the row.
// 0241 adds database_mode (dropped by 0288) and extension_db_logins, deployment state with no org or account
// reference, and extension_data_purges (requested_by cleared by account erasure, deployment scope).
// 0242 adds extension_db_logins.reconciled_generation and desired_generation, the handoff OID and
// owner of extension_handoff_tables, and extension_data_purges.confirmed_generation: deployment
// state with no org or account reference.
// 0243 adds only triggers. 0244 adds extension_replica_status.serving_sha512 (the revision a
// replica serves): deployment state with no org or account reference, no erasure rule.
// 0245 adds extension_revision_grants.revoked_by_keys: deployment grant state with no personal
// data or org or account reference. Keep it when erasing an account or organization.
// 0246 drops permission snapshots and their account erasure field. The grant rules remain.
// 0247 renames the replica placement column. The deployment report still needs no erasure rule.
// 0248 adds client_build_loads, removed by the deployment account erasure batch and by the
// cascading foreign keys to the account and client build.
// 0249 adds the account's embed credential cutoff and the deployment exposure table.
// The account and org batches redact report evidence and check that no subject references remain.
// 0250 adds authentication time and source to sessions. Account erasure deletes the session row.
// 0251 adds pending browser kill snapshots. Account and org erasure redact their evidence.
// The notification targets have an org row rule and cascade with the organization.
// 0252 adds platform capability denials (deployment policy with no subject reference) and org
// capability denials (an org row rule; the org foreign key cascades).
// 0253 adds platform extension point defaults: deployment policy with no account or org reference.
// 0254 adds extension_capacity_overrides: org rows have an erasure rule and an org FK with
// ON DELETE CASCADE. Deployment rows have no subject reference. No rows refer to accounts.
// 0255 adds extension_lane_demand: org rows have an erasure rule and the org FK cascades.
// Deployment samples have no org or account reference.
// 0256 changes no schema. 0257 adds extension_replica_isolation.catalog_version and
// catalog_reported_at: deployment state with no org or account reference, no erasure rule.
// 0258 adds device_private_hosts and conversation_device_directories: org row rules (removed before
// devices, approvals and conversations), children of devices and approvals, device dependents of
// account erasure; granted_by is an account reference without an FK in the account residual list.
// device_machines gains consent columns without references.
// 0259 adds devices.keep_awake: a device setting, no account or org reference.
// 0260 adds device_private_hosts.kill_tags and kill_acked_at: the owed kill of a revoked host, no
// account or org reference; the row's own rules erase them with it.
// 0262 adds devices.logged_out_at: a device state, no account or org reference.
// 0263 adds device_machines.program_run_id: a program fact, no account or org reference.
// 0264 signing data was removed by 0268. Its historical audit records remain.
// 0265 adds cache_revision to extension_org_overrides. This random UUID identifies a row
// revision, carries no account reference and is erased with the org's override row.
// 0266 adds deployment install attempts and receipts. Account erasure clears the reviewer.
// Named review scope is represented by attempt-specific digests. No org rows are owned here.
// 0267 adds the UTC day and event count to conversations. Both counters are erased with the
// conversation and introduce no new references.
// 0268 replaces delegations. Device consent, person mode, work bindings and dependencies
// are org and device dependents. Outstanding stops fence erasure before any device cascade.
// 0269 removes the intent to call-grant FK. Retired uncertain work never proves a stop.
// 0270 device retirement and reductions live on their machine. Task revisions carry no references.
// 0271 private Browser network snapshots belong to the org and device owner.
// 0272 drops the obsolete instance identity without changing ownership.
// 0273 host decisions and placements belong to the device, its owner and org.
// The optional placement_id on a host service follows the existing service ownership.
// 0275 network history and access counters are erased with the device and org.
// 0276 records dispatch on the existing device service placement without changing ownership.
// 0277 pins live work and settlement challenges to the original enrollment. Terminal erasure
// audits and discards outstanding work before the device without claiming a confirmed stop.
// 0278 adds display-only host containment to device_machines without changing ownership.
// 0279 adds device cleanup evidence, erased before its allocations. Neither owns stop authority.
// 0281 withdrawal progress belongs to the org and is independent of individual devices.
// 0282 keeps account-free create intents under the org until disposition, before allocations
// and org keys. Completed passes cascade only at final org deletion. Routes, retained platform
// versions, digest keys, spent digests, lookups, resources, recovery, orphan records and tickets
// are deployment state with no org or account references.
// 0286 drops devices.network_mode and devices.network_hosts. The permission_config_stage
// singleton contains only the platform baseline and hashes, with no org or account references.
// 0287 adds device_relogin: one replacement decision per candidate, org-owned (the org FK is its
// only FK and cascades). Ownership comes from the personal device row, which it does not
// reference, and from the account and session it names while pending. Org and account purge
// erase whole rows before the device parents.
// 0288 drops database_mode (deployment state with no org or account reference).
// 0289 adds columns only: catalog_item_versions.automation_templates (plugin content, no org or
// account references) and automations.template_ref / template_update / coalesce_seconds (erased
// with their automation row; template_ref names a plugin and template, no FK). No new relation,
// constraint or FK.
// 0290 adds device_listing_changes: org-owned change counters keyed by conversation, device,
// provider or grant ids, without FKs to them and with no account column. A late org row rule
// removes what the triggers write while earlier rules delete those rows; the org FK cascades.
// 0291 adds device_host_service_starts: the latest start outcome of a host service, keyed like
// device_host_services and owned the same way (an org row rule and a device child rule, a device
// dependent of terminal device erasure; org and device FKs cascade), with no account column.
// 0292 adds device_engine_pairings: the single platform row of the device Engine pairing, with no
// org or account reference (enrolled_by is system or operator, never an account), so it needs no
// erasure rule and is kept when an org or account is erased.
// 0293 adds deployment state only: retained version seq, fingerprint, created and retired
// times; the allocation's credential_origin and its generated platform pin (FK to the retained
// version, ON DELETE RESTRICT: erasure deletes allocations, never versions); the orphan expiry and
// records rebuilt on a surrogate orphan_id with an allocation or a cleanup resource key (no org or
// account references); the retired-fingerprint tombstones are route state with no org or account
// reference, kept after release; devices.engine_unauthorized_at is a device column erased with
// its row.
// 0294 adds device_e2b_marker_check (the single platform row of the E2B marker secret's check
// value, no org or account reference, kept) and device_e2b_inventory_sightings: listed late-create
// E2B orphans of an org's allocations (an org row rule; the allocation FK cascades, so a device
// erasure removes them with its allocations), with no account column.
// 0295 drops grant, directory, work and dependency timing columns: no account or org references,
// no constraint or FK that erasure relies on. Ownership is unchanged.
// 0296 adds device_create_intents.reconcile_failures: a counter erased with its intent row, no
// account or org reference.
// 0297 adds per-device network fences and command tag tombstones. Both are org rows
// with no account reference and cascade from the device.
// 0298 carries opaque allocation and tree ids on the existing binding, host and tag
// rows. Their existing org rules erase them. The recovery and lookup columns are
// deployment-only, immutable and removed with the corresponding cleanup work.
// The private alias policy digest belongs to the immutable platform route.
// 0299 adds channel_connections.consumed_events. The existing org rule deletes these
// counts and bounded refusal receipts with the connection. They contain vendor message
// IDs, reasons and timestamps, with no account reference or change to created_by erasure.
// 0300 adds device_provider_allocations.docker_disk_mb. The workspace quota has no subject
// reference and is erased with its allocation by the existing org and device rules.
// 0302 retains Docker launch tags independently of pruned bindings until erasure. The allocation configuration and incarnation
// and the binding origin disappear with their rows and add no account references.
// 0304 (2026-12-21) adds device_e2b_backstop. Org-owned scheduling metadata has no
// account reference and cascades with its intent. Receipt functions add no subject data.
// 0305 records named icon hashes on each catalog version. They have no subject references
// and are erased with the version by the existing catalog_item_versions rule.
// 0306 adds the E2B alias, template ID and timeout. All are account-independent and
// erased with device_provider_allocations under its existing ownership rule.
// 0307 keeps deployment template history. Account erasure clears requested_by.
// 0308 adds extension_profile and extension_profile_leases. Profile hashes, replica
// incarnations, generations and expiry are deployment state without subject references.
// extension_revision_grants.personal_storage is a package tree digest. Existing grant
// approver erasure remains unchanged. No additional org or account erasure is needed.
// 0309 adds extension_storage_cleanup_policy, extension_storage_cleanup_attempts and
// extension_storage_cleanup_changes. Deployment grants, opaque credential comparison
// tags, withdrawal epochs, replica and operation UUIDs and transaction facts contain
// no account, org, object or vendor upload identifiers. They require no subject erasure.
// 0310 adds only an index. 0311 stores one local launch per conversation. The
// conversation FK cascades. Account and org batches erase remaining display
// rows by owner and check detached account and device references before completion.
// 0312 adds per-account output read positions. The org and conversation FK
// cascades on hard deletion. Account batches and residual checks also cover
// former owners' positions on conversations that now belong to someone else.
// 0313 adds private title evidence on the conversation: account, device, mode,
// turn, decision, binding, tree, placement and message IDs plus a terminal sequence.
// Tombstoning for deletion, retention or erasure clears the whole candidate.
// Account batches also clear former owners' candidates on surviving rows.
// Residual and device checks cover the JSON account and device IDs independently
// of the conversation's current owner and device. No new keys or FK edges.
// 0314 stores model and effort on device_local_launches. Neither choice adds a
// subject reference. Account and org erasure and the conversation cascade remove
// both with the launch row under the existing 0311 rules.
// 0315 stores local message and Stop positions and non-dispatch evidence.
// 0316 stores the latest command and goal read attempts with no observation.
// Both cascade with their conversation and have org cleanup rules. Account
// erasure and residual checks cover a previous owner's slots independently.
// A slot referencing a device in another org blocks that device's erasure.
// 0317 restart rows pin the enrollment and carry its exact owner, without raw proofs.
// Erase leaves first under org, personal-device and historical-enrollment fences.
// Committed delivery blocks evidence disposal until the journal finish is recorded.
// 0322 and 0323 add transaction and boot boundaries to the cursor with no new subject
// references. Erasure of the enrollment cursor also removes both boundaries.
// 0324 stores a single-use permit digest or spent marker on the 0316 slot.
// Neither adds subject references. Both disappear with the slot.
// 0326 stores a follow-up's log position, enrollment and deadline until settlement.
// The org rule and conversation cascade cover hard deletion. Tombstoning also
// clears the windows before device cleanup. No separate account ownership.
// 0327 adds the pending enrollment to local_stop_intents. It is erased with
// the intent by the existing org rule and conversation cascade.
// 0328 adds a clock flag to local_send_windows, erased with its row under
// the existing org rule and conversation cascade. It adds no subject reference.
// 0329 adds placement flags to conversations, automations and their runs. They are erased with their rows.
// The fingerprint includes relation/column identities and ordered PK, UNIQUE and inbound/outbound FK
// columns and actions, including FKs from outside the kernel schema.
export async function orgCatalogDrift(db: KernelSchemaDb): Promise<string | undefined> {
  const { rows } = await sql<{ fingerprint: string }>`
WITH catalog AS (
  SELECT jsonb_build_array('relation', c.relname, c.relkind)::text AS entry
    FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'capybara' AND c.relkind IN ('r','p','f')
  UNION ALL
  SELECT jsonb_build_array('column', c.relname, a.attname, t.typname)::text
    FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid
    JOIN pg_catalog.pg_type t ON t.oid = a.atttypid
    WHERE n.nspname = 'capybara' AND c.relkind IN ('r','p','f') AND a.attnum > 0 AND NOT a.attisdropped
  UNION ALL
  SELECT jsonb_build_array('constraint', n.nspname, c.relname, k.contype, k.conname,
    ARRAY(SELECT a.attname FROM unnest(k.conkey) WITH ORDINALITY u(num, ord)
      JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid AND a.attnum = u.num ORDER BY u.ord),
    tn.nspname, target.relname, k.confdeltype, k.confupdtype,
    ARRAY(SELECT a.attname FROM unnest(k.confkey) WITH ORDINALITY u(num, ord)
      JOIN pg_catalog.pg_attribute a ON a.attrelid = target.oid AND a.attnum = u.num ORDER BY u.ord)
  )::text
    FROM pg_catalog.pg_constraint k JOIN pg_catalog.pg_class c ON c.oid = k.conrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    LEFT JOIN pg_catalog.pg_class target ON target.oid = k.confrelid
    LEFT JOIN pg_catalog.pg_namespace tn ON tn.oid = target.relnamespace
    WHERE (n.nspname = 'capybara' OR tn.nspname = 'capybara') AND k.contype IN ('f','p','u')
)
SELECT md5(string_agg(entry, chr(10) ORDER BY entry COLLATE "C")) AS fingerprint FROM catalog
`.execute(db);

  return rows[0]?.fingerprint === "3b867648a18864dd265ccfa880ec0249" ? undefined : "schema-drift";
}
