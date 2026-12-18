# Org purge and account erasure deletion map

This map implements PR 4 of the [operations baseline plan](2026-12-02-operations-baseline.md)
under [the retention and erasure design](../specs/2026-12-02-operations-baseline-design.md#3-retention-and-erasure).
The catalog baseline is core commit `35988381a` (#1264), through `0217_retention.sql`.

## Evidence and review boundary

A disposable PostgreSQL 17 database ran all 217 migrations through the kernel migrator. The inventory
contains 142 relations, 1,461 columns, and 424 primary, unique, and foreign-key constraints from the
`capybara` schema. This is the exact inspection query for constraints. Inspect column types and
nullability through `pg_attribute`, including identity-bearing fields with no FK. Follow writers and
readers when a foreign key describes association and the owning code defines disposition.

```sql
SELECT source.relname AS source, con.conname, con.contype, target.relname AS target,
       con.confdeltype, pg_get_constraintdef(con.oid) AS definition
FROM pg_constraint con
JOIN pg_class source ON source.oid = con.conrelid
JOIN pg_namespace ns ON ns.oid = source.relnamespace
LEFT JOIN pg_class target ON target.oid = con.confrelid
WHERE ns.nspname = 'capybara' AND con.contype IN ('f', 'p', 'u')
ORDER BY source.relname, con.contype, con.conname;
```

Foreign-key actions are useful evidence for ordering. A cascade can erase a shared business record
or the only proof of an external cleanup obligation. A nullable FK can leave sensitive data behind.
The job checks every phase under the subject's scope, with a fail-closed check before removing
either parent. Exercise every blocking edge with live rows and assert that an unexpected
dependency leaves the request blocked and the parent present.

Independent review matched both table lists to all 142 live catalog relations, checked the
ownership selectors against their services, and corrected the display-file, tool-spec and
package references and the device high-water key type. The map treats the outstanding
partner and adapter checks below as blocking work.

## Admission and phase boundaries

- Org deletion keeps using `OrgLock.lockForRemoval`, owner authorization, and the permission
  ceiling lock before tombstoning. The existing transaction transfers or removes owned items,
  revokes service credentials, clears the selected org from sessions, and owes run stops and
  lifecycle deliveries. Queue the new maintenance request in that transaction. Older tombstones can
  be discovered idempotently. The request survives dropping the org row so its opaque status
  remains readable for a bounded period.
- Account erasure requires a confirmed super-admin web session. The request enters through the
  existing admin authority and account disable path. Recheck the last active super admin and
  the last active owner of every surviving org before admission. Serialize owner changes with that
  decision. Revoke web and personal credentials and fence reactivation in the acceptance
  transaction. Discover org work through actual ownership and references as well as membership.
- Keep a separate default-off erasure gate. Deployments may already have enabled conversation
  retention in PR 3. Accept account erasure only once the erasure gate is enabled. Retain the existing org storage
  scheduler while old API, model-serving, gateway, and worker replicas drain.
  Gate the replacement prefix cleanup on verified external work, reference cleanup, the deletion
  fence, the configured storage deadline, and the longest applicable recovery hold.
- Claim bounded batches in durable phase order. Resolve owners from the request and run each
  batch under that org scope. Record a continuation in the transaction that advances progress.
  Take external cleanup intent before an external call, then verify its effect outside the
  transaction. A missing job or adapter response requires verification or an explicit disposition.
- Keep opaque completed status for the operator. Remove the target's identifying data from the
  request and its progress after completion. A generic status may disclose an unresolved category
  to an authorized operator. Past user-authored text in another person's content falls outside the
  structured erasure scope and remains visible as a scope boundary.

### Ownership sources

- The org deletion entry, token and outbox handling live in [OrgsService](../../../packages/kernel/src/orgs/orgs.service.ts).
  [OwnedItems](../../../packages/kernel/src/catalog/owned-items.ts) transfers shared rows before the org disappears.
  [ComponentPromotion](../../../packages/kernel/src/catalog/component-promotion.ts) stages promoted bytes in deployment storage.
- [Retention's existing batch](../../../packages/kernel/src/retention/purge-batch.ts) uses the parent to select event ownership.
  Older events can still have a null `org_id`. The same batch preserves the conversation root while descendants drain.
- [Account disable](../../../packages/kernel/src/identity/accounts.ts) rechecks live super-admin authority, revokes credentials,
  and publishes permission changes. [Offboarding](../../../packages/kernel/src/orgs/offboarding.ts) owns member cleanup for the
  ordinary offboarding action. Its agent transfer and role counts do not decide private ownership or active-owner survival for erasure.
- [Audit](../../../packages/kernel/src/identity/audit.ts) stores detached actor and target references.
  The account update path writes the patch in `detail`, including display name. A row whose actor differs
  from its erased subject can therefore need redaction.
- [Run deletion](../../../packages/kernel/src/runtime/run-deletion.ts),
  [lifecycle delivery](../../../packages/kernel/src/extensions/lifecycle-hooks.ts) and
  [usage report obligations](../../../packages/kernel/src/retention/report-obligations.ts)
  describe effects that may outlive the original request or its outbox row.

## Org purge

1. In the existing org removal lock transaction tombstone, apply OwnedItems.onOrgDeleted, stop admission and durably owe cleanup. Snapshot installed-plugin requirements before uninstall/ownership rewrites. Do not discard the last evidence of pending/failed cleanup.
2. Wait for run/eval stop, background tasks, usage, lifecycle and sandbox reconciliation, device notices, storage retention and recovery deadlines. Each retry locks and rechecks target and generation. Org scoping selects rows. It does not fence writes.
3. Delete root permission epochs before their roots disappear, run checkpoints before runs, and device evidence before devices, after provider acknowledgement, and replacement decisions (`device_relogin`) before the personal device, machine and session rows that prove their owner. Match kind as well as ID for polymorphic epochs. Release file and snapshot references and complete blob sweep before claiming the prefix. Execute bounded child-first batches under target scope, including small-child tables with unbounded aggregate cardinality.
4. Finish late audit/outbox/key cleanup, independently verify external blockers, then persist completion and remove the fenced org in the same transaction. A generation CAS and durable independent completion record make redelivery harmless.

Computed child-first FK layers for direct org and simple parent-owned rows only. These layers describe relational constraints. Special semantic and external phases above take precedence. Conversation self-FK requires leaves first.

1. account_initial_passwords, agent_members, agent_template_versions, agent_versions, api_tokens, attachments, audit_events, automation_acceptance, automation_conversations, automation_event_deliveries, automation_grants, automation_offers, automation_runs, background_tasks, catalog_item_org_switches, catalog_item_scope_orgs, catalog_org_grants, catalog_requests, channel_card_messages, channel_deliveries, channel_threads, component_org_switches, component_scope_orgs, connector_tool_account_policies, connector_tools, conversation_events, conversation_files, conversation_queue, conversation_tool_grants, device_conversation_notices, device_defaults, device_generation_high_water, device_host_services, device_instance_destructions, device_instances, device_loopback_grants, device_machines, device_permission_reports, device_projects, device_relogin, device_service_event_cursors, device_service_events, device_site_grants, directory_exclusions, eval_results, extension_capacity_overrides, extension_client_reports, extension_org_configs, extension_org_overrides, file_previewers, file_shares, inbox_items, invitations, memberships, model_budget_member_usage, model_budget_org_usage, model_disabled, model_purpose_mappings, model_usage, org_anonymous_accounts, org_data_keys, org_extension_point_defaults, org_git_push_denials, org_network_allowances, org_notices, org_tool_policies, outbox, platform_sealed_inputs, platform_sealed_reveals, plugin_import_staging, plugin_install_components, plugin_scope_sync_failures, questions, retention_coverage, retention_work, sandbox_operation_payload_chunks, secrets, skill_change_requests, skill_versions, tool_grants, tool_outputs, trigger_cause_handles, usage_report_obligations

2. agent_templates, automations, channel_connections, eval_cases, files, plugin_installs, sandbox_operation_intents, skills, trigger_events

3. blobs, permission_call_grants

4. approvals

5. connectors, runs

6. conversations

7. devices, eval_runs

8. eval_sets

9. agents

### Org table dispositions

| Table | Target row selector | Disposition |
|---|---|---|
| `_migrations` | none | Retain account or deployment resource. No org-owned row selection. |
| `account_avatar_uploads` | none | Retain account or deployment resource. No org-owned row selection. |
| `account_initial_passwords` | conversation_id IN (SELECT id FROM conversations WHERE org_id=O) | Remove before parent, after obligations. |
| `accounts` | last_org_id = O | Clear pointer. Handle synthetic guest separately. Never delete people on membership alone. |
| `agent_members` | agent_id IN (SELECT id FROM agents WHERE org_id=O) | Remove before parent, after obligations. |
| `agent_template_versions` | template_id IN (SELECT id FROM agent_templates WHERE org_id=O) | Remove before parent, after obligations. |
| `agent_templates` | org_id = O | Remove in bounded dependency order after drains. |
| `agent_versions` | agent_id IN (SELECT id FROM agents WHERE org_id=O) | Remove before parent, after obligations. |
| `agents` | org_id = O | Remove in bounded dependency order after drains. |
| `api_tokens` | org_id = O | Remove in bounded dependency order after drains. |
| `approvals` | org_id = O | Remove in bounded dependency order after drains. |
| `attachments` | org_id = O | Remove in bounded dependency order after drains. |
| `audit_events` | org_id = O | Remove late after last audit-producing step. |
| `automation_acceptance` | org_id = O | Remove in bounded dependency order after drains. |
| `automation_conversations` | org_id = O | Remove in bounded dependency order after drains. |
| `automation_event_deliveries` | org_id = O | Remove in bounded dependency order after drains. |
| `automation_grants` | automation_id IN (SELECT id FROM automations WHERE org_id=O) | Remove before parent, after obligations. |
| `automation_offers` | org_id = O | Remove in bounded dependency order after drains. |
| `automation_runs` | org_id = O | Remove in bounded dependency order after drains. |
| `automations` | org_id = O | Remove in bounded dependency order after drains. |
| `background_tasks` | org_id = O | Drain or reconcile terminal launch/stop before removal. |
| `blobs` | org_id = O | Reference-checked, claimed, externally confirmed removal via scoped blob sweep. |
| `bootstrap_run_started` | none | Retain account or deployment resource. No org-owned row selection. |
| `bootstrap_runs` | none | Retain account or deployment resource. No org-owned row selection. |
| `catalog_files` | SHA-256 from removed catalog versions and staging manifests | Preserve hashes with surviving references. Reuse the reference and touch checks of the catalog display-file sweep, then verify exclusive bytes are gone. |
| `catalog_item_org_switches` | org_id = O | Remove in bounded dependency order after drains. |
| `catalog_item_scope_orgs` | org_id = O | Remove in bounded dependency order after drains. |
| `catalog_item_versions` | item_id in verified removed catalog_items | Resolve via catalog/extension lifecycle. Preserve deployment and transferred references. No global uninstall by package name. |
| `catalog_items` | owner_org_id = O | Run existing transfer-or-remove. Preserve transferred rows and immutable origin provenance. Physically remove former owner’s tombstones only after checking surviving references and external bytes. Block unexpected live ownership. |
| `catalog_org_grants` | org_id = O | Remove in bounded dependency order after drains. |
| `catalog_requests` | org_id = O | Remove in bounded dependency order after drains. |
| `channel_card_messages` | connection_id IN (SELECT id FROM channel_connections WHERE org_id=O) | Remove before parent, after obligations. |
| `channel_connections` | org_id = O | Remove in bounded dependency order after drains. |
| `channel_deliveries` | connection_id IN (SELECT id FROM channel_connections WHERE org_id=O) | Remove before parent, after obligations. |
| `channel_threads` | connection_id IN (SELECT id FROM channel_connections WHERE org_id=O) | Remove before parent, after obligations. |
| `component_org_switches` | org_id = O | Remove in bounded dependency order after drains. |
| `component_scope_orgs` | org_id = O | Remove in bounded dependency order after drains. |
| `connector_tool_account_policies` | org_id = O | Remove in bounded dependency order after drains. |
| `connector_tools` | connector_id IN (SELECT id FROM connectors WHERE org_id=O) | Remove before parent, after obligations. |
| `connectors` | org_id = O | Remove in bounded dependency order after drains. |
| `conversation_events` | conversation_id IN (SELECT id FROM conversations WHERE org_id=O) | Bounded by (conversation_id, seq), using parent ownership through the 0215 nullable org_id backfill. Existing event purge checks usage delivery before deletion. |
| `conversation_files` | org_id = O | Remove in bounded dependency order after drains. |
| `conversation_queue` | conversation_id IN (SELECT id FROM conversations WHERE org_id=O) | Remove before parent, after obligations. |
| `conversation_tool_grants` | conversation_id IN (SELECT id FROM conversations WHERE org_id=O) | Remove before parent, after obligations. |
| `conversations` | org_id = O | Delegate root tree purge. Lock, drain, remove leaves first. 0227 columns: `external` (target extension, key, label and start options; target config, no personal data), `external_state` and `external_delivered_seq` (operational) are row-scoped with no FK and go with the row, like `title`; `agent_id` became nullable with its FK unchanged. Account erasure tombstones an external root through `markDeleted`, which also owes `deleted` to the target; no new rule. |
| `deployment_settings` | none | Retain account or deployment resource. No org-owned row selection. |
| `device_conversation_notices` | org_id = O | Confirm delivery or contractual recovery expiry before deleting. |
| `device_defaults` | org_id = O | Remove in bounded dependency order after drains. |
| `device_generation_high_water` | device_id::text IN (SELECT id FROM devices WHERE org_id=O) | Remove only after provider/operation drain. Retain key lineage through recovery hold. |
| `device_host_services` | org_id = O | Remove after the machine revocation is verified: a deleted device's owed host service stops are settled on the device-side guarantee (its closed or refused machine stops every host service). Added with 0222. |
| `device_instance_destructions` | device_id IN (SELECT id FROM devices WHERE org_id=O) | Remove only after provider/operation drain. Retain key lineage through recovery hold. |
| `device_instances` | org_id = O | Destroy actual instance and reconcile destruction before releasing record. |
| `device_loopback_grants` | org_id = O | Remove in bounded dependency order after drains. |
| `device_machines` | org_id = O | Revoke/close remote connections and reconcile device services. |
| `device_permission_reports` | device_id IN (SELECT id FROM devices WHERE org_id=O) | Remove only after provider/operation drain. Retain key lineage through recovery hold. |
| `device_projects` | device_id IN (SELECT id FROM devices WHERE org_id=O) | Remove only after provider/operation drain. Retain key lineage through recovery hold. |
| `device_relogin` | org_id = O | One decision per proposed local device replacement, retained through sign-out, retirement and reversible org deletion. Erase whole rows in ascending candidate_hash pages of 128 under the locked org and ascending device locks, before `device_machines` and `devices`, after irreversible destruction gates. Parentless rows (device, machine or owner already gone) are direct org rows. Never rely on the org FK cascade, which is only the final backstop, and never clear the owner mapping while a decision survives. Blockers: any surviving binding in another org or to another owner. Added with 0287. |
| `device_service_event_cursors` | org_id = O | Remove in bounded dependency order after drains. Added with 0223. |
| `device_service_events` | org_id = O | Remove in bounded dependency order after drains (undelivered events of a removed device are dropped). Added with 0223. |
| `device_site_grants` | org_id = O | Remove in bounded dependency order after drains. |
| `devices` | org_id = O | Keep parent available for provider destruction and manual child selectors. |
| `directory_exclusions` | org_id = O | Remove in bounded dependency order after drains. |
| `eval_cases` | org_id = O | Remove in bounded dependency order after drains. |
| `eval_results` | org_id = O | Remove in bounded dependency order after drains. |
| `eval_runs` | org_id = O | Remove in bounded dependency order after drains. |
| `eval_sets` | org_id = O | Remove in bounded dependency order after drains. |
| `extension_blobs` | none | Retain account or deployment resource. No org-owned row selection. |
| `extension_capacity_overrides` | org_id = O | Remove the org override in bounded batches. The org FK cascades. Keep deployment overrides with NULL org_id. |
| `extension_catalog_sources` | item_id in verified removed catalog_items | Resolve via catalog/extension lifecycle. Preserve deployment and transferred references. No global uninstall by package name. |
| `extension_client_builds` | none | Retain account or deployment resource. No org-owned row selection. |
| `extension_client_reports` | org_id = O | Preserve NULL admin reports. Lock/check tombstone inside write transaction. |
| `extension_deployment_configs` | none | Retain account or deployment resource. No org-owned row selection. |
| `extension_installs` | catalog_item_id in verified removed catalog_items | Resolve via catalog/extension lifecycle. Preserve deployment and transferred references. No global uninstall by package name. |
| `extension_name_owners` | none | Retain account or deployment resource. No org-owned row selection. |
| `extension_org_configs` | org_id = O | Retain plugin settings until cleanup completes. |
| `extension_org_overrides` | org_id = O | Retain config until cleanup completes. |
| `extension_packages` | package and build identifiers from erased org staging and removed catalog sources | Preserve independently retained deployment packages. Verify exclusive import bytes in PG and deployment storage, including generated client assets, before completion. |
| `extension_permission_snapshots` | none | Retain account or deployment resource. No org-owned row selection. |
| `extension_replica_status` | none | Retain account or deployment resource. No org-owned row selection. |
| `file_previewers` | org_id = O | Remove in bounded dependency order after drains. |
| `file_shares` | org_id = O | Revoke and release snapshot before blob sweep. |
| `files` | org_id = O | Tombstone and release through file service and scoped sweep. |
| `identities` | none | Retain account or deployment resource. No org-owned row selection. |
| `inbox_items` | org_id = O | Remove in bounded dependency order after drains. |
| `invitations` | org_id = O | Remove in bounded dependency order after drains. |
| `lg_checkpoint_writes` | thread_id in run IDs joined to scoped conversations | Use existing bounded run cleanup. |
| `lg_checkpoints` | thread_id in run IDs joined to scoped conversations | Use existing bounded run cleanup. |
| `local_passwords` | none | Retain account or deployment resource. No org-owned row selection. |
| `marketplace_entries` | none | Retain account or deployment resource. No org-owned row selection. |
| `marketplace_icon_failures` | none | Retain account or deployment resource. No org-owned row selection. |
| `marketplace_icons` | none | Retain account or deployment resource. No org-owned row selection. |
| `marketplaces` | none | Retain account or deployment resource. No org-owned row selection. |
| `memberships` | org_id = O | Remove in bounded dependency order after drains. |
| `model_budget_member_usage` | org_id = O | Delete only target org buckets after settlement. |
| `model_budget_org_usage` | org_id = O | Delete only with whole org after settlement. |
| `model_disabled` | org_id = O | Remove in bounded dependency order after drains. |
| `model_prices` | none | Retain account or deployment resource. No org-owned row selection. |
| `model_purpose_mappings` | org_id = O | Remove in bounded dependency order after drains. |
| `model_usage` | org_id = O | Drain owed usage detail before removal. |
| `org_anonymous_accounts` | org_id = O | Capture synthetic account ID before removing map. Remove verified exclusively org-owned, loginless guest through account dependency handling. |
| `org_data_keys` | org_id = O | Remove after encrypted records, credentials, devices and plugin cleanup. |
| `org_extension_point_defaults` | org_id = O | Keep provider resolution available until external cleanup is acknowledged. |
| `org_git_push_denials` | org_id = O | Remove in bounded dependency order after drains. |
| `org_network_allowances` | org_id = O | Remove in bounded dependency order after drains. |
| `org_notices` | org_id = O | Remove only this org’s notices. Notices in surviving orgs stay. |
| `org_tool_policies` | org_id = O | Remove in bounded dependency order after drains. |
| `orgs` | id = O | Remove last under exclusive admission fence after all holds, checks, completion and prefix acknowledgement. |
| `outbox` | org_id = O | Purge dead letters only after explicit disposition of usage/lifecycle. Queued/deferred jobs require separate ownership checks. |
| `permission_authority_epochs` | (kind=org AND id=O) OR (kind=device/root AND id in scoped devices/root conversations) | Clear after applicable writers drain and before parent disappears. Keep platform epoch. |
| `permission_call_grants` | org_id = O | Remove in bounded dependency order after drains. |
| `permission_config_publication` | none | Retain account or deployment resource. No org-owned row selection. |
| `platform_agent_template_versions` | template_id in verified removed platform_agent_templates | Resolve via catalog/extension lifecycle. Preserve deployment and transferred references. No global uninstall by package name. |
| `platform_agent_templates` | owner_org_id = O | Run existing transfer-or-remove. Preserve transferred rows and immutable origin provenance. Physically remove former owner’s tombstones only after checking surviving references and external bytes. Block unexpected live ownership. |
| `platform_connector_templates` | owner_org_id = O | Run existing transfer-or-remove. Preserve transferred rows and immutable origin provenance. Physically remove former owner’s tombstones only after checking surviving references and external bytes. Block unexpected live ownership. |
| `platform_icons` | none | Retain account or deployment resource. No org-owned row selection. |
| `platform_notices` | none | Retain account or deployment resource. No org-owned row selection. |
| `platform_sealed_inputs` | conversation_id IN (SELECT id FROM conversations WHERE org_id=O) | Remove before parent, after obligations. |
| `platform_sealed_reveals` | org_id = O | Remove in bounded dependency order after drains. |
| `platform_skill_versions` | skill_id in verified removed platform_skills | Resolve via catalog/extension lifecycle. Preserve deployment and transferred references. No global uninstall by package name. |
| `platform_skills` | owner_org_id = O | Run existing transfer-or-remove. Preserve transferred rows and immutable origin provenance. Physically remove former owner’s tombstones only after checking surviving references and external bytes. Block unexpected live ownership. |
| `platform_theme_versions` | theme_id in verified removed platform_themes | Resolve via catalog/extension lifecycle. Preserve deployment and transferred references. No global uninstall by package name. |
| `platform_themes` | owner_org_id = O | Run existing transfer-or-remove. Preserve transferred rows and immutable origin provenance. Physically remove former owner’s tombstones only after checking surviving references and external bytes. Block unexpected live ownership. |
| `plugin_import_staging` | org_id = O | Release external staging according to its storage owner. |
| `plugin_install_components` | install_id IN (SELECT id FROM plugin_installs WHERE org_id=O) | Remove before parent, after obligations. |
| `plugin_installs` | org_id = O | Retain install identity/evidence until plugin data disposition completes. |
| `plugin_scope_sync_failures` | org_id = O | Remove in bounded dependency order after drains. |
| `push_preferences` | none | Retain account or deployment resource. No org-owned row selection. |
| `push_registrations` | none | Retain account or deployment resource. No org-owned row selection. |
| `questions` | org_id = O | Remove in bounded dependency order after drains. |
| `retention_coverage` | org_id = O | Remove after final detail/provenance batches. Sweeps generate coverage. |
| `retention_work` | org_id = O | Remove terminal conversation and age-scan work. The separate erasure request survives parent deletion. |
| `run_recovery_cursors` | none | Retain deployment keyset marker (since,run_id) even after run disappears. It is an ordering boundary. |
| `runs` | conversation_id IN (SELECT id FROM conversations WHERE org_id=O) | Remove before parent, after obligations. |
| `sandbox_operation_intents` | org_id = O | Wait for reconciliation and external disposition before deleting. |
| `sandbox_operation_payload_chunks` | operation_id IN (SELECT operation_id FROM sandbox_operation_intents WHERE org_id=O) | Remove before parent, after obligations. |
| `secrets` | org_id = O | Remove after external cleanup needs credentials. Preserve deployment sentinel and other orgs. |
| `sessions` | current_org_id = O | Clear current org. Preserve account session. |
| `skill_change_requests` | org_id = O | Remove in bounded dependency order after drains. |
| `skill_versions` | skill_id IN (SELECT id FROM skills WHERE org_id=O) | Remove before parent, after obligations. |
| `skills` | org_id = O | Remove in bounded dependency order after drains. |
| `subagent_dispatches` | parent_conversation_id or child_conversation_id in scoped conversations | Remove dispatch links before tree removal. Validate both ends if data inconsistent. |
| `tool_grants` | org_id = O | Remove in bounded dependency order after drains. |
| `tool_outputs` | org_id = O | Remove in bounded dependency order after drains. |
| `tool_specs` | hashes derived from erased runs, private agent rosters and connector definitions | Both spec and spec_text can contain private names and descriptions. Capture hashes before dropping sources, preserve surviving replay references, and erase exclusive bytes or block until orphan ownership is verified. |
| `trigger_cause_handles` | org_id = O | Remove in bounded dependency order after drains. |
| `trigger_events` | org_id = O | Remove in bounded dependency order after drains. |
| `usage_report_obligations` | org_id = O | Wait for acknowledged delivery or explicit failed-delivery disposition, including jobs already transferred to BullMQ. |

### Org late writes and obligations

- Lifecycle delivery outbox is org_id NULL. Match queue cap-kernel-lifecycle, exact mount and data.payload.orgId. Stop-deleted-org work also has NULL org_id and data.orgId. Match the specific queue/name and payload schema. Arbitrary JSON text matching can cross tenants. Outbox deletion on enqueue is not a delivery receipt. Failed or disappeared BullMQ records need durable disposition. Missing plugin handler logging success is insufficient.
- ClientReports.recordForOrg checks before a separate upsert. Audit helper, secrets/org_data_keys, device evidence and other non-org-FK writers can reintroduce detail after a scan. Guard writers transactionally or use a DB-backed existence/admission fence that permits authorized tombstone cleanup, and repeat final absence checks while holding the fence. Check both direct and parent-mediated non-FK writes.
- Ownership provenance (origin_org_id) on surviving deployment components is immutable by catalog convention. Retain the transferred resource. Catalog display files and extension packages are deployment content-addressed resources. Capture references before removing manifests. Preserve surviving references and verify exclusive display and package bytes, including generated client assets, are removed through the owning provider.
- AnonymousGuest.ensure creates an actual active loginless account and membership in one transaction. Preserve its identity until the verified account cleanup phase so an orphan is not silently left active.
- Core checkpoint thread_id is the run ID, not conversation ID. Report rows, device attestations and authority vectors need manual cleanup independent of ordinary FK cascades. Kernel schema inventory excludes plugin schemas and Redis/external resources, covered separately.


## Account erasure

| Table | Current account FKs | Other identity columns | Disposition |
|---|---|---|---|
| `_migrations` | — | — | Retain shared infrastructure. Remove associations through a deleted owning parent or the named external boundary. |
| `account_avatar_uploads` | (account_id) ON DELETE CASCADE | — | Delete final/staging avatar objects and verify no late signed PUT can repopulate them. |
| `account_initial_passwords` | (account_id) ON DELETE CASCADE, (recipient_account_id) ON DELETE CASCADE | — | Delete by subject OR recipient OR personal conversation. Never decrypt secrets into receipts. |
| `accounts` | — | — | Disable and fence first. Delete profile and parent last. |
| `agent_members` | (account_id) ON DELETE CASCADE | — | Delete subject rows after discovering all scopes. Clear separate historical actor references. |
| `agent_template_versions` | — | — | Delete versions of removed artifact. Preserve shared versions, clear historical authors and typed IDs copied into definitions. |
| `agent_templates` | — | — | Retain shared infrastructure. Remove associations through a deleted owning parent or the named external boundary. |
| `agent_versions` | (created_by) NO ACTION | — | Delete versions of removed artifact. Preserve shared versions, clear historical authors and typed IDs copied into definitions. |
| `agents` | (owner_account_id) NO ACTION | — | Delete private agent and private work after draining. Transfer shared org/members agents to locked active authorized owner. Inspect soft-deleted rows too. |
| `api_tokens` | (account_id) ON DELETE CASCADE, (created_by) NO ACTION | — | Revoke/delete all personal tokens, including stale ones. Retain independently org-owned tokens, clear creator. Capture personal token IDs for audit lookup. |
| `approvals` | (decided_by) ON DELETE SET NULL, (requested_for) ON DELETE CASCADE | — | Cancel pending work through services. Remove personal approvals/answers, residual actor and typed personal references in surviving spec/input/detail/scopes. |
| `attachments` | (account_id) NO ACTION | — | Revoke personal shares, delete owned file/attachment/association and staging/legacy objects. Verify sweep of uniquely owned bytes while preserving other live references. |
| `audit_events` | — | `actor_account_id` | Redact actor account/token, target, nested personal identity, including rows whose actor and target differ. |
| `automation_acceptance` | (account_id) ON DELETE CASCADE | — | Delete subject rows after discovering all scopes. Clear separate historical actor references. |
| `automation_conversations` | — | — | Cancel, drain and delete account-owned schedules, grants, offers and children. Inspect survivors for paused_by, principal, subject/trigger keys. |
| `automation_event_deliveries` | — | — | Cancel, drain and delete account-owned schedules, grants, offers and children. Inspect survivors for paused_by, principal, subject/trigger keys. |
| `automation_grants` | — | — | Cancel, drain and delete account-owned schedules, grants, offers and children. Inspect survivors for paused_by, principal, subject/trigger keys. |
| `automation_offers` | (account_id) ON DELETE CASCADE | — | Cancel, drain and delete account-owned schedules, grants, offers and children. Inspect survivors for paused_by, principal, subject/trigger keys. |
| `automation_runs` | — | — | Cancel, drain and delete account-owned schedules, grants, offers and children. Inspect survivors for paused_by, principal, subject/trigger keys. |
| `automations` | — | `account_id`, `paused_by` | Cancel, drain and delete account-owned schedules, grants, offers and children. Inspect survivors for paused_by, principal, subject/trigger keys. |
| `background_tasks` | — | `trigger_account_id`, `cancel_requested_by` | Stop and reconcile external work. Await required recovery holds before deleting dependent work, payloads and grants. Remove subject/decider/trigger/canceller on survivors. |
| `blobs` | — | — | Revoke personal shares, delete owned file/attachment/association and staging/legacy objects. Verify sweep of uniquely owned bytes while preserving other live references. |
| `bootstrap_run_started` | — | — | Retain shared infrastructure. Remove associations through a deleted owning parent or the named external boundary. |
| `bootstrap_runs` | — | — | Retain shared infrastructure. Remove associations through a deleted owning parent or the named external boundary. |
| `catalog_files` | — | — | Capture hashes from the account’s removed staging manifests. Preserve surviving references and verify exclusive display bytes are gone through the catalog sweep. |
| `catalog_item_org_switches` | (updated_by) ON DELETE SET NULL | — | Retain shared artifacts. Clear historical provenance, pending personal requests, structured review/source detail. |
| `catalog_item_scope_orgs` | — | — | Retain shared infrastructure. Remove associations through a deleted owning parent or the named external boundary. |
| `catalog_item_versions` | (imported_by) ON DELETE SET NULL | — | Retain shared artifacts. Clear historical provenance, pending personal requests, structured review/source detail. |
| `catalog_items` | (created_by) ON DELETE SET NULL | — | Retain shared artifacts. Clear historical provenance, pending personal requests, structured review/source detail. |
| `catalog_org_grants` | (granted_by) ON DELETE SET NULL | — | Retain shared artifacts. Clear historical provenance, pending personal requests, structured review/source detail. |
| `catalog_requests` | (decided_by) ON DELETE SET NULL, (org_decided_by) ON DELETE SET NULL, (requested_by) ON DELETE SET NULL | — | Retain shared artifacts. Clear historical provenance, pending personal requests, structured review/source detail. |
| `channel_card_messages` | — | — | Delete affected threads, mappings and delivery locators. Clear pending_thread_account_id. Reconcile external sends. Remote delivered copies are external. |
| `channel_connections` | (created_by) NO ACTION | — | Retain org resources, anonymize historical creator and scrub member keys/acknowledgements from structured configuration. |
| `channel_deliveries` | — | `pending_thread_account_id` | Delete affected threads, mappings and delivery locators. Clear pending_thread_account_id. Reconcile external sends. Remote delivered copies are external. |
| `channel_threads` | (account_id) ON DELETE CASCADE | — | Delete affected threads, mappings and delivery locators. Clear pending_thread_account_id. Reconcile external sends. Remote delivered copies are external. |
| `component_org_switches` | (updated_by) ON DELETE SET NULL | — | Retain shared artifacts. Clear historical provenance, pending personal requests, structured review/source detail. |
| `component_scope_orgs` | — | — | Retain shared infrastructure. Remove associations through a deleted owning parent or the named external boundary. |
| `connector_tool_account_policies` | (account_id) ON DELETE CASCADE | — | Delete subject rows after discovering all scopes. Clear separate historical actor references. |
| `connector_tools` | — | — | Retain shared infrastructure. Remove associations through a deleted owning parent or the named external boundary. |
| `connectors` | (created_by) NO ACTION | — | Retain org resources, anonymize historical creator and scrub member keys/acknowledgements from structured configuration. |
| `conversation_events` | — | — | Purge the account’s conversation trees through the existing service. Report mentions found in surviving append-only logs without persisting event IDs or payloads on the receipt. |
| `conversation_files` | — | — | Revoke personal shares, delete owned file/attachment/association and staging/legacy objects. Verify sweep of uniquely owned bytes while preserving other live references. |
| `conversation_queue` | — | `account_id` | Purge personal trees by existing services, including thread-keyed checkpoints. Inspect other users’ logs/queues and derivative checkpoints for typed personal fields. Preserve their free-form quotes. |
| `conversation_tool_grants` | — | — | Purge personal trees by existing services, including thread-keyed checkpoints. Inspect other users’ logs/queues and derivative checkpoints for typed personal fields. Preserve their free-form quotes. |
| `conversations` | (account_id) NO ACTION | — | Purge personal trees by existing services, including thread-keyed checkpoints. Inspect other users’ logs/queues and derivative checkpoints for typed personal fields. Preserve their free-form quotes. |
| `deployment_settings` | (updated_by) NO ACTION | — | Retain shared config/asset, null historical actors (including non-FK authors), inspect structured values for typed subject fields. |
| `device_conversation_notices` | — | — | Revoke personal grants/credentials, confirm instance destruction and owed service notices before removing personal device tree. Retain shared devices. Clear project creator and personal machine bindings. |
| `device_defaults` | — | `account_id` | Delete subject rows after discovering all scopes. Clear separate historical actor references. |
| `device_generation_high_water` | — | — | Revoke personal grants/credentials, confirm instance destruction and owed service notices before removing personal device tree. Retain shared devices. Clear project creator and personal machine bindings. |
| `device_host_services` | — | — | Revoke personal grants/credentials, confirm instance destruction and owed service notices before removing personal device tree. Owed host service stops of the deleted device are settled on the device-side guarantee. Retain shared devices. Clear project creator and personal machine bindings. |
| `device_instance_destructions` | — | — | Revoke personal grants/credentials, confirm instance destruction and owed service notices before removing personal device tree. Retain shared devices. Clear project creator and personal machine bindings. |
| `device_instances` | — | — | Revoke personal grants/credentials, confirm instance destruction and owed service notices before removing personal device tree. Retain shared devices. Clear project creator and personal machine bindings. |
| `device_loopback_grants` | — | — | Revoke personal grants/credentials, confirm instance destruction and owed service notices before removing personal device tree. Retain shared devices. Clear project creator and personal machine bindings. |
| `device_machines` | — | `account_id` | Revoke personal grants/credentials, confirm instance destruction and owed service notices before removing personal device tree. Retain shared devices. Clear project creator and personal machine bindings. |
| `device_permission_reports` | — | — | Revoke personal grants/credentials, confirm instance destruction and owed service notices before removing personal device tree. Retain shared devices. Clear project creator and personal machine bindings. |
| `device_projects` | — | `created_by` | Revoke personal grants/credentials, confirm instance destruction and owed service notices before removing personal device tree. Retain shared devices. Clear project creator and personal machine bindings. |
| `device_relogin` | — | `device_id`, `predecessor_id`, `successor_id`, `account_id`, `session_id` | Pending rows bind the account (`account_id`) and a platform session (`session_id`); every row names its owner only through the personal device (`device_id`, no FK) and the machine it replaced or created (`predecessor_id`, `successor_id`, no FK). Erase whole rows across every org before generic rules and device cleanup: direct pending `account_id`, reverse `session_id` owner matches and rows of the account's personal devices (all outcomes, including soft deletes). Block, never infer, when a session names another account, a link crosses org, device or owner, or a terminal row cannot be attributed to a device (an org purge may delete it within its own scope; the account-completion block stays). `candidate_hash`, `code_hash` and the approval JSON never reach receipts, jobs, audit or logs. Added with 0287. |
| `device_service_event_cursors` | — | — | Revoke personal grants/credentials, confirm instance destruction and owed service notices before removing personal device tree. Retain shared devices. Clear project creator and personal machine bindings. |
| `device_service_events` | — | — | Revoke personal grants/credentials, confirm instance destruction and owed service notices before removing personal device tree. Retain shared devices. Clear project creator and personal machine bindings. |
| `device_site_grants` | — | — | Revoke personal grants/credentials, confirm instance destruction and owed service notices before removing personal device tree. Retain shared devices. Clear project creator and personal machine bindings. |
| `devices` | (owner_account_id) NO ACTION | — | Revoke personal grants/credentials, confirm instance destruction and owed service notices before removing personal device tree. Retain shared devices. Clear project creator and personal machine bindings. |
| `directory_exclusions` | (account_id) ON DELETE CASCADE, (created_by) ON DELETE SET NULL | — | Delete subject rows after discovering all scopes. Clear separate historical actor references. |
| `eval_cases` | (added_by) NO ACTION | — | Preserve unrelated org work, remove copied private fixtures/results/replays incl snapshots, plans, predictions and judge. Inspect source even if added by another member. Anonymize historical org actors. |
| `eval_results` | (labeled_by) ON DELETE SET NULL | `claimed_by` | Preserve unrelated org work, remove copied private fixtures/results/replays incl snapshots, plans, predictions and judge. Inspect source even if added by another member. Anonymize historical org actors. |
| `eval_runs` | (created_by) NO ACTION | — | Preserve unrelated org work, remove copied private fixtures/results/replays incl snapshots, plans, predictions and judge. Inspect source even if added by another member. Anonymize historical org actors. |
| `eval_sets` | (created_by) NO ACTION | — | Preserve unrelated org work, remove copied private fixtures/results/replays incl snapshots, plans, predictions and judge. Inspect source even if added by another member. Anonymize historical org actors. |
| `extension_blobs` | — | — | Retain shared infrastructure. Remove associations through a deleted owning parent or the named external boundary. |
| `extension_capacity_overrides` | — | — | Keep org and deployment capacity settings. They have no account references. |
| `extension_catalog_sources` | — | — | Retain shared infrastructure. Remove associations through a deleted owning parent or the named external boundary. |
| `extension_client_builds` | — | — | Retain shared infrastructure. Remove associations through a deleted owning parent or the named external boundary. |
| `extension_client_reports` | — | — | Keep shared operational records. Strip residual identity from structured detail, last errors and dismissals. |
| `extension_deployment_configs` | (updated_by) ON DELETE SET NULL | — | Retain shared config/asset, null historical actors (including non-FK authors), inspect structured values for typed subject fields. |
| `extension_installs` | (installed_by) ON DELETE SET NULL, (updated_by) ON DELETE SET NULL | — | Retain shared config/asset, null historical actors (including non-FK authors), inspect structured values for typed subject fields. |
| `extension_name_owners` | — | — | Retain shared infrastructure. Remove associations through a deleted owning parent or the named external boundary. |
| `extension_org_configs` | (updated_by) NO ACTION | — | Retain shared config/asset, null historical actors (including non-FK authors), inspect structured values for typed subject fields. |
| `extension_org_overrides` | (created_by) ON DELETE SET NULL, (updated_by) ON DELETE SET NULL | — | Retain shared config/asset, null historical actors (including non-FK authors), inspect structured values for typed subject fields. |
| `extension_packages` | (uploaded_by) ON DELETE SET NULL | — | Clear creator provenance on retained deployment packages. Capture exclusively owned aborted import package and client build identifiers and verify byte cleanup. |
| `extension_permission_snapshots` | — | `approved_by` | Retain shared config/asset, null historical actors (including non-FK authors), inspect structured values for typed subject fields. |
| `extension_replica_status` | — | — | Keep shared operational records. Strip residual identity from structured detail, last errors and dismissals. |
| `file_previewers` | — | — | Retain shared infrastructure. Remove associations through a deleted owning parent or the named external boundary. |
| `file_shares` | (created_by) ON DELETE CASCADE, (revoked_by) ON DELETE SET NULL | — | Revoke personal shares, delete owned file/attachment/association and staging/legacy objects. Verify sweep of uniquely owned bytes while preserving other live references. |
| `files` | (account_id) ON DELETE CASCADE | — | Revoke personal shares, delete owned file/attachment/association and staging/legacy objects. Verify sweep of uniquely owned bytes while preserving other live references. |
| `identities` | (account_id) ON DELETE CASCADE | — | Revoke and delete subject rows including login, external IDs/profile, IP, device names and push token. Capture lookup selectors before removal. |
| `inbox_items` | (account_id) ON DELETE CASCADE | — | Delete owned inbox. Clear structured personal links/actions/detail/dedupe references on other recipients. |
| `invitations` | (accepted_by) NO ACTION, (created_by) NO ACTION | — | Revoke outstanding personal authority and clear historical inviter/acceptor from surviving org invitations. |
| `lg_checkpoint_writes` | — | — | Purge through the account’s owned run threads. Preserve surviving users’ checkpoints with their conversations. |
| `lg_checkpoints` | — | — | Purge through the account’s owned run threads. Preserve surviving users’ checkpoints with their conversations. |
| `local_passwords` | (account_id) ON DELETE CASCADE | — | Revoke and delete subject rows including login, external IDs/profile, IP, device names and push token. Capture lookup selectors before removal. |
| `marketplace_entries` | — | — | Retain shared infrastructure. Remove associations through a deleted owning parent or the named external boundary. |
| `marketplace_icon_failures` | — | — | Retain shared infrastructure. Remove associations through a deleted owning parent or the named external boundary. |
| `marketplace_icons` | — | — | Retain shared infrastructure. Remove associations through a deleted owning parent or the named external boundary. |
| `marketplaces` | (created_by) ON DELETE SET NULL | — | Retain shared config/asset, null historical actors (including non-FK authors), inspect structured values for typed subject fields. |
| `memberships` | (account_id) ON DELETE CASCADE | — | Delete subject rows after discovering all scopes. Clear separate historical actor references. |
| `model_budget_member_usage` | (account_id) ON DELETE CASCADE | — | Delete subject rows after discovering all scopes. Clear separate historical actor references. |
| `model_budget_org_usage` | — | — | Preserve surviving org keys, settled totals, independent provider usage and coverage. Record coverage bounds for deleted underlying observations. |
| `model_disabled` | (disabled_by) ON DELETE SET NULL | — | Retain shared config/asset, null historical actors (including non-FK authors), inspect structured values for typed subject fields. |
| `model_prices` | (updated_by) ON DELETE SET NULL | — | Retain shared config/asset, null historical actors (including non-FK authors), inspect structured values for typed subject fields. |
| `model_purpose_mappings` | (updated_by) ON DELETE SET NULL | — | Retain shared config/asset, null historical actors (including non-FK authors), inspect structured values for typed subject fields. |
| `model_usage` | — | — | Preserve surviving org keys, settled totals, independent provider usage and coverage. Record coverage bounds for deleted underlying observations. |
| `org_anonymous_accounts` | (account_id) ON DELETE CASCADE | — | Kernel-generated live guest principal. Coordinate replacement with channel resolver or block. Deleting mapping alone allows recreation. |
| `org_data_keys` | — | — | Preserve surviving org keys, settled totals, independent provider usage and coverage. Record coverage bounds for deleted underlying observations. |
| `org_extension_point_defaults` | (updated_by) ON DELETE SET NULL | — | Retain shared config/asset, null historical actors (including non-FK authors), inspect structured values for typed subject fields. |
| `org_git_push_denials` | (updated_by) ON DELETE SET NULL | — | Retain shared config/asset, null historical actors (including non-FK authors), inspect structured values for typed subject fields. |
| `org_network_allowances` | (created_by) ON DELETE SET NULL | — | Retain shared config/asset, null historical actors (including non-FK authors), inspect structured values for typed subject fields. |
| `org_notices` | (dismissed_by) ON DELETE SET NULL | — | Keep shared operational records. Strip residual identity from structured detail, last errors and dismissals. |
| `org_tool_policies` | (updated_by) ON DELETE SET NULL | — | Retain shared config/asset, null historical actors (including non-FK authors), inspect structured values for typed subject fields. |
| `orgs` | (created_by) NO ACTION | — | Retain shared config/asset, null historical actors (including non-FK authors), inspect structured values for typed subject fields. |
| `outbox` | — | — | Drain or explicitly disposition side effects. Inspect data, job IDs, dead rows and queue copies. Preserve nonterminal evidence and report obligations. |
| `permission_authority_epochs` | — | — | Invalidate stale authority and inspect kind/id or projection for typed subject identifiers. |
| `permission_call_grants` | (account_id) NO ACTION, (decided_by) NO ACTION | — | Stop and reconcile external work. Await required recovery holds before deleting dependent work, payloads and grants. Remove subject/decider/trigger/canceller on survivors. |
| `permission_config_publication` | — | — | Invalidate stale authority and inspect kind/id or projection for typed subject identifiers. |
| `platform_agent_template_versions` | — | `created_by` | Delete versions of removed artifact. Preserve shared versions, clear historical authors and typed IDs copied into definitions. |
| `platform_agent_templates` | — | — | Retain shared infrastructure. Remove associations through a deleted owning parent or the named external boundary. |
| `platform_connector_templates` | — | — | Retain shared infrastructure. Remove associations through a deleted owning parent or the named external boundary. |
| `platform_icons` | — | — | Retain shared infrastructure. Remove associations through a deleted owning parent or the named external boundary. |
| `platform_notices` | (dismissed_by) ON DELETE SET NULL | — | Keep shared operational records. Strip residual identity from structured detail, last errors and dismissals. |
| `platform_sealed_inputs` | (recipient_account_id) ON DELETE CASCADE | — | Delete by subject OR recipient OR personal conversation. Never decrypt secrets into receipts. |
| `platform_sealed_reveals` | (recipient_account_id) ON DELETE CASCADE | — | Delete by subject OR recipient OR personal conversation. Never decrypt secrets into receipts. |
| `platform_skill_versions` | — | `created_by` | Delete private agent work and release object prefixes. Transfer shared skill maintainer only to authorized active member. Clear historical actors. Inspect shared manifest/definition. |
| `platform_skills` | — | — | Retain shared infrastructure. Remove associations through a deleted owning parent or the named external boundary. |
| `platform_theme_versions` | — | `created_by` | Delete private agent work and release object prefixes. Transfer shared skill maintainer only to authorized active member. Clear historical actors. Inspect shared manifest/definition. |
| `platform_themes` | — | — | Retain shared infrastructure. Remove associations through a deleted owning parent or the named external boundary. |
| `plugin_import_staging` | (created_by) ON DELETE CASCADE | — | Cancel staged imports. Reclaim staged object prefix before row removal. |
| `plugin_install_components` | — | — | Retain shared infrastructure. Remove associations through a deleted owning parent or the named external boundary. |
| `plugin_installs` | (installed_by) ON DELETE SET NULL | — | Retain shared config/asset, null historical actors (including non-FK authors), inspect structured values for typed subject fields. |
| `plugin_scope_sync_failures` | — | — | Keep shared operational records. Strip residual identity from structured detail, last errors and dismissals. |
| `push_preferences` | (account_id) ON DELETE CASCADE | — | Delete subject rows after discovering all scopes. Clear separate historical actor references. |
| `push_registrations` | (account_id) ON DELETE CASCADE | — | Revoke and delete subject rows including login, external IDs/profile, IP, device names and push token. Capture lookup selectors before removal. |
| `questions` | (answered_by) ON DELETE SET NULL | — | Cancel pending work through services. Remove personal approvals/answers, residual actor and typed personal references in surviving spec/input/detail/scopes. |
| `retention_coverage` | — | — | Preserve surviving org keys, settled totals, independent provider usage and coverage. Record coverage bounds for deleted underlying observations. |
| `retention_work` | — | — | Drain or explicitly disposition side effects. Inspect data, job IDs, dead rows and queue copies. Preserve nonterminal evidence and report obligations. |
| `run_recovery_cursors` | — | — | Retain shared infrastructure. Remove associations through a deleted owning parent or the named external boundary. |
| `runs` | (trigger_account_id) NO ACTION | — | Stop and reconcile external work. Await required recovery holds before deleting dependent work, payloads and grants. Remove subject/decider/trigger/canceller on survivors. |
| `sandbox_operation_intents` | — | `account_id` | Stop and reconcile external work. Await required recovery holds before deleting dependent work, payloads and grants. Remove subject/decider/trigger/canceller on survivors. |
| `sandbox_operation_payload_chunks` | — | — | Stop and reconcile external work. Await required recovery holds before deleting dependent work, payloads and grants. Remove subject/decider/trigger/canceller on survivors. |
| `secrets` | — | — | Clear exact per-user kernel connector credentials across orgs. Preserve unrelated org/client secrets. Require verified cleanup for plugin-managed personal data. |
| `sessions` | (account_id) ON DELETE CASCADE | — | Revoke and delete subject rows including login, external IDs/profile, IP, device names and push token. Capture lookup selectors before removal. |
| `skill_change_requests` | (decided_by) NO ACTION, (requested_by_account) NO ACTION | — | Delete private agent work and release object prefixes. Transfer shared skill maintainer only to authorized active member. Clear historical actors. Inspect shared manifest/definition. |
| `skill_versions` | (created_by) NO ACTION | — | Delete private agent work and release object prefixes. Transfer shared skill maintainer only to authorized active member. Clear historical actors. Inspect shared manifest/definition. |
| `skills` | (created_by) NO ACTION, (maintainer_account_id) NO ACTION | — | Delete private agent work and release object prefixes. Transfer shared skill maintainer only to authorized active member. Clear historical actors. Inspect shared manifest/definition. |
| `subagent_dispatches` | — | — | Purge personal trees by existing services, including thread-keyed checkpoints. Inspect other users’ logs/queues and derivative checkpoints for typed personal fields. Preserve their free-form quotes. |
| `tool_grants` | (account_id) ON DELETE CASCADE | — | Delete subject rows after discovering all scopes. Clear separate historical actor references. |
| `tool_outputs` | — | — | Purge personal trees by existing services, including thread-keyed checkpoints. Inspect other users’ logs/queues and derivative checkpoints for typed personal fields. Preserve their free-form quotes. |
| `tool_specs` | — | — | Capture hashes for erased private agent rosters, connector definitions, and runs. Preserve surviving replay references. Clear both representations for exclusively owned specs or block on unknown orphan ownership. |
| `trigger_cause_handles` | — | `cause_account_id` | Revoke handles. Remove directed event, audience, subject, facts and dedupe/causal account fields. Drain effects. |
| `trigger_events` | — | `cause_account_id` | Revoke handles. Remove directed event, audience, subject, facts and dedupe/causal account fields. Drain effects. |
| `usage_report_obligations` | — | — | Drain or explicitly disposition side effects. Inspect data, job IDs, dead rows and queue copies. Preserve nonterminal evidence and report obligations. |

### Admission, transfer and finalization

Accept only a human session under SuperAdminLock.lockAndAuthorize. Re-read actor and target while holding the lock. Reject removal of the final active super admin and final active owner of each surviving org. Serialize membership additions, moves, role changes, offboarding, org creation/deletion and all active/disabled changes against the same decision. Lock affected orgs in deterministic order, re-read memberships and active peer owners under locks. An unlocked discovery snapshot plus an account row lock does not serialize a concurrent addition in a new org. Existing OffboardingService.offboard counts memberships with role=owner without filtering account status and transfers all agents. Calling it as-is both preserves private data and can choose a disabled successor. Existing AccountsService.updateAccount takes permission ceiling locks as well. Preserve its global order. Recheck active status and org role when transferring each artifact. For members-only agents also enforce actual access/authority for takeover. Where existing authorization does not grant access, block for a permitted successor. Clear historical authors via nullable provenance (some current NOT NULL NO ACTION constraints require a migration), never record a past event as authored by the successor.

Discover scopes independently of current membership: previous offboarding leaves conversations and credentials/provenance. Include all surviving and tombstoned orgs with references and deployment rows with NULL org. Use asPlatform only for discovery/deployment, then asOrg for each org. A durable request/tombstone must fence reactivation and identity linking in all writers. Disable+revoke sessions, push regs and personal tokens+owe worker in one transaction. Stale callbacks (OAuth code redemption, token refresh/writeback, SSO/bind/directory sync, trigger, queue, provider), in-flight uploads and previously admitted writes must revalidate before commit, or hold a durable barrier through their maximum lifetime. Do not permanently retain raw external identifiers as resurrection guards. Separate a new legitimate upstream provisioning event after successful erasure from replay of pre-request input. Finalization scans remaining typed references before locking the account. The serializable deletion rechecks concurrent incoming FK rows and rejects a conflicting snapshot. Make duplicate requests return existing opaque operation. Keep request receipt access-restricted, expiring and free of PII after completion.

### Retention, external data and evidence

Credentials.clearAccount handles namespace kernel and user ownership under credentials:app:<connector>:user:<account>. Also consider pending OAuth PKCE state and token refresh leases. IdentityBinding stores external identity/email in a 15-minute Redis binding. SSO link tickets and OAuth state are independently keyed. Account FKs do not touch Redis, broker payloads, plugin storage or deployment/account-avatars/<accountId>/. Revoke or wait verified expiry with a fence against stale writes, enumerating inactive connectors and historical scopes. Never erase another member's credentials or a surviving org client credential. Verify object-store absence after the signed write window, separately from DB row removal. Exported backups, remote provider records and others' free-form quotes belong in the status scope. A missing confirmation for a kernel-managed external device or staged object is an outstanding blocker, not successful erasure.

For audit, capture transient subject selectors (internal ID, token IDs, external source/ID, email, login and known historical paired fields) before source deletion, with access and retention bounded. Audit actor, target and detail are independent: for example account.updated copies patch including displayName into detail. Identify action-specific typed nested object/array references and related identity snapshots. Remove the specific fields that describe the subject while preserving unrelated metadata and other people’s information. Clear owned links, directed actions and typed snapshots on surviving inbox items. Other people’s append-only conversation history is a scope boundary. Its bounded report runs without an account lock and keeps only the boundary label.

Removing member counters leaves model_budget_org_usage unchanged. Use retention/jobs.ts coverage helpers in the transaction that removes run/usage observations. Preserve settled org totals and usage.report obligations until fulfilled or explicitly disposed of under policy. Re-check late job effects before finishing. Exercise two replicas racing disable/demotion, last-owner removal, transfer, directory rebind, OAuth refresh, late pushes and old outbox replay. Include a private agent, a members-only agent, disabled would-be successor, removed membership, dual recipient/subject sealed credentials, independent org service token, private-source shared eval fixture, shared blob and audit row with subject only inside nested detail.

## External resources and rollout

| Resource | Existing owner and evidence | Required erasure fence and completion |
|---|---|---|
| Org and plugin object prefixes | storage/storage.service.ts deletes kernel/<org>/ and plugins/<plugin>/<org>/ for every ever-approved or loaded plugin. object-store-s3 checks per-object DeleteObjects errors. storage/purge.ts claims stale/unclaimed tombstones, calls outside the transaction and stamps storage_purged_at. | Pin the complete prefix list/provider identity before removing snapshots or installs. After holds, lifecycle, blob work, device notices, presigned writes and other writers drain, list each exact prefix to verified exhaustion, including an already stamped org. A historical provider that cannot be accessed needs a blocker. Record completion before removing org. The SDK verifies current objects only. Historic S3 versions, vendor backups and retention policies are separate boundaries. |
| File library and snapshots | files/blob-references.ts checks all file statuses and every file_shares.blob_id, even revoked ones. files/blob-sweep.job.ts locks candidates, checks references in a fresh statement and owes blob deletion. files/blob-objects.ts verifies again. shares/sweep.job.ts and periodic blob sweep skip deleted orgs. | Revoke shares and relinquish only eligible snapshot links. Mark target files deleted. Drain upload staging first, including historic staging_key and existing forms' expiry + slack. Scoped tombstone sweep and account-ID-limited batch use the fenced authorized cutoff. Persist target blob IDs for account verification: a surviving file/share retains the object. Other accounts' deleted files retain their normal hold. Check unreferenced deletion and candidate exhaustion independently of SKIP LOCKED emptiness. Never purge a surviving org prefix. |
| Attachments, skill packages and avatars | conversations/attachments.service.ts removes expired unbound uploads and read copies. A bound agent avatar has null expiry. identity/account-avatars.service.ts stores account-avatars/<account>/<upload> in deployment/, outside every org. Its sweep deletes expired objects before rows and skips unavailable storage. | Reuse conversation purge for roots, separately enumerate standalone/agent attachments, resolve shared agent ownership, release remaining bindings, await expiry of presigned forms, delete/verify object key before discarding row. Verify exact account-avatar prefix after all writes have expired. Surviving catalog/skill versions may point into deployment storage. Preserve transferred and shared versions via existing catalog ownership rules. Review unshared removed version object_prefix references before releasing platform objects. |
| Devices and managed operations | devices/devices.service.ts remove soft-deletes, revokes machine and owes sandbox-destroy-for. sandbox/sandbox.service.ts destroyInactive handles tombstoned orgs, own provider only, using leases and generation fence. destroyRow destroys instance AND FS, by deterministic name on missing handles, before removing device_instances. Inactivity-only destruction preserves FS. | Wait for running commands, holders, operation reconciliation, managed-service cancellation, conversation device notices and viewer/access grants. Preserve provider, rows, key material and handles until acknowledged. Missing provider/failed cleanup is a blocker. device-docker removes volumes and containers. Device-e2b kills paused/running FS. Device-local destroy only forgets binding/enrollment, and kernel deliberately excludes dial-in from operation destruction proof. Local host files, offline processes and independently retained device content are explicit boundaries. |
| Plugin-owned data | extensions/lifecycle-hooks.ts records one org-less outbox row per subscribing plugin. A loaded version missing its handler logs/drops. Exhausted deliveries log failure. memory registers member/agent/org handlers. Its member purge deletes memories and owners but leaves admin_access_log.admin_account_id and owner_account_id. | Snapshot obligations/version before tombstone logs or installs disappear. Require committed cleanup receipt or independently verified postcondition and audited disposition for failures. No generic tenant cleanup API for opaque plugin data. A missing queue job, queue completion with missing handler, or removal of extension is insufficient. Reconcile interrupted receipts, and never drop a whole plugin schema serving multiple orgs. |
| Additional plugin resources | Official migration owners: collab (projects, members, items, comments, activity, decisions, events and its own outbox), todo (todos and snapshots), example-board (cards), example-counter (counter and events), device-local (connections/bindings), memory. Collab registers run.lifecycle only and enqueues delayed decisions/event drain. Plugin-managed KV in ctx/kv.ts has plugin-scoped keys and positive TTL without a universal maximum. ctx/queue.ts names queues by plugin, accepts arbitrary payload, and retains up to 1000 completed / 5000 failed jobs. | Where installed, require version-specific ownership/retention proof. Account join keys and embedded data may survive DB row deletion. Third-party plugins may store externally or make network calls. Generic KV/queue deletion by tenant substring risks other tenants and misses opaque identifiers. List unknown/unverified providers visibly. Local cleanup cannot retroactively delete delivered push/channel messages, remote connector documents, vendor records or third-party copies. |
| Kernel jobs, usage, tokens and secrets | orgs/orgs.service.ts softDeleteIn currently discards pending org-tagged outbox except usage reports. Stop/lifecycle cleanup is owed without org_id. outbox dead letters survive. retention/report-obligations.ts and usage delivery state provide checks for legacy and tracked reports. ctx/secrets.ts stores encrypted rows in PG, per-org data key. Plugins can choose arbitrary entry keys. | Fence producers, preserve or reconstruct outstanding object/operation work by IDs before outbox cleanup. Drain both SQL (including dead/NULL-org rows matched by recognized payload) and BullMQ waiting, active, delayed, retries and retained failed records. Recover from claims. Explicitly dispose of irrecoverable delivery before deleting source. Redact/remove terminal retained job payloads with personal fields. Revoke kernel tokens, sessions/enrollment and registrations. Remote token invalidation needs provider support, and remote messages/quotes are scope boundaries. Retain org DEK until consumers, external cleanup and surviving transfers finish. |
| Rollout | Legacy prefix scheduler is solely age driven. A newer replica cannot fence a concurrently running older scheduler with its own configuration. | Leave legacy scheduler during mixed-version overlap. Keep new destructive paths off. Drain every prior API, worker and other writer, enable replacement scheduler prerequisites and producer tracking, then enable destructive work. Re-verify prefixes even on earlier storage_purged_at, and reconcile missing legacy rows through explicit evidence or a blocker. Never use timestamps or idle queue as proof of successful cleanup. |

Existing test evidence to reuse: kernel/test/files/blob-sweep{,.dual}.test.ts, storage/storage.service.test.ts, attachments/{attachments.service,read-attachments}.test.ts, identity/account-avatar.test.ts, sandbox/{lifecycle,unreachable,providers-per-device}.test.ts, extensions/lifecycle-hooks{,.dual}.test.ts, orgs/offboarding-outbox.test.ts, retention/{purge.dual,worker}.test.ts, runtime/usage-report-outbox.test.ts. These are existing component tests, not a verification run of PR 4. Exercise missing handler/provider, legacy success stamp with objects remaining, still-valid upload after delete, last-page/stale lock, shared blob and failed queue cases in new end-to-end coverage.
