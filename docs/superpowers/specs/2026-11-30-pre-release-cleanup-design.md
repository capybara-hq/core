# Pre-release compatibility cleanup

Existing release-candidate deployments upgrade in place and retain accounts, organizations,
conversations, files, and collaboration data. This batch removes dedicated rc compatibility paths
and contracts the retired schema in one migration. Operators recreate devices and review and
resave permission settings under the current keys as part of the rollout.

## Removal inventory

The evidence below was checked against core `992325853` and plugins `f92dbb755`, both from
`origin/main`. Kernel paths are relative to `packages/kernel/src/` unless shown otherwise.

| Finding | Delete | Current behavior to verify |
| --- | --- | --- |
| `legacy-compat-layers`, `special-cased-names` | `sandbox/legacy-retirement.ts` and its module, legacy freeze and lease gates, `sandbox/cloud-permission-snapshot.ts` and its module, `infra/cli/permission-cutover.ts`, `apps/capybara/src/commands/permissions.ts`, and `devices/legacy-cleanup.job.ts`. Remove `LOCAL_RETIREMENT_PROVIDER` in `sandbox/providers.ts:17` and all 17 non-test references including the declaration. Remove the retirement-only device view, recheck operation and UI. | Device routing uses declared capabilities such as `servesDialIn`. Current device authority, admission, lifecycle fencing and exact operation revocation continue. Record a provider-confirmed destruction against the exact incarnation for current revoke recovery. |
| `legacy-compat-layers` | `background/retire-legacy-tasks.job.ts` and legacy SID branches in `background/` (store, poll, stop, output and callers). The retirement job also settles revoked managed starts. | Move that responsibility to current operation reconciliation. Exact stops and acknowledgments, terminal task transitions, wake rules and durable retries still apply. A different generation, an unreachable provider or lost supervision supplies no proof of an end. |
| `legacy-compat-layers`, `special-cased-names` | Remove SDK `retirementProof`, the proof RPC and `DeviceProvider.retirement`, device `src/exec/retirement-journal.ts` and receipt-only coverage, and the official `device-local` implementation in its provider, frames and feature decoding. | Keep exact execution refs, binding checks, durable operation supervision and fail-closed handling of live or uncertain work. The provider may decline a new binding until its existing safety checks establish it is safe. |
| `legacy-compat-layers` | `config/permission-migration.ts`, `LEGACY_PERMISSION_KEYS` and conversion diagnostics in `config/load.ts:75–130`, and `config migrate-permissions`. Remove legacy reads, conversions and dual writes in `sandbox/device-sandbox-settings.ts:32,370`, `orgs/device-network-setting.ts:71–125`, `orgs/settings.service.ts:1127–1179`, `identity/settings.ts:1182–1198` and the permission configuration publication reader. | Keep current settings precedence and ceilings, fail-closed validation, publication compare-and-swap, semantic revisions and transactional revocation. |
| `older-kernel-exemption-expired` | `OLDER_KERNEL_PENDING` (`tools/checks/src/web-ui.ts:1395–1401`) and older-kernel assumptions in `apps/web/src/lib/org-settings.ts` and its consumers. | Match the current GET/PATCH response, including required `sandboxToolPolicy`, `deployment`, `sandboxLimits` and `effectiveNetwork`. Preserve genuinely optional overrides and admin-only GET data. |
| `legacy-compat-layers` | `files/library-backfill.ts`, its scheduling/dispatch and blob-sweep gate, `file_shares.object_key` and `shares/share-objects.ts` (the latter still queries that column). Remove rc `attachments` rows with `purpose = 'chat'` and the expiry sweep's special case in `conversations/attachments.service.ts:1177`. Remove the retired `extension_org_configs.config` column and org secrets with the `plugin-config:` prefix. Remove the `tier:` grant rows and special readers/refusals in `automations/grant-rules.ts:219` and callers. | Keep file and share blob references, retention and fenced deletion. Keep attachment purposes `skill-package`, `agent-avatar` and `read`. Keep extension enablement, org override copies and their secret namespaces. Network and Git grants retain their existing rules. |
| `template-connectors-three-convergers` | `catalog/template-connector-reconcile.ts`, startup use, `orgsMissing()` and the `templateConnectorsReconciled` marker. | The queued ensure and current connector-kind sweep remain active. |
| `trigger-sweep-heal-ladders` | The pre-acceptance pending-directed re-dispatch and its give-up branch in `automations/events/sweep.job.ts:44,110–116,360–380`. | Keep transactional dispatch and acceptance, offer expiry, retention, and current lost coalesce-window recovery. |
| `replay-forces-compat` | `LegacyDevicePathsPayload` and rc renderers in `runtime/context/device-paths.ts:16–168`, the old device-paths union arm, permission-context upconversion and `readDirectories` stripping in `conversations/events.ts:312–322,466,1527`. Remove the pre-depth fallback and pre-0195 compact-origin fallback in `runtime/run-worker.ts:720,1116`. | Keep current event positions, hashes and model-visible text, and zero drift on current-format logs. Compact runs carry an explicit origin in the run row. |
| `legacy-compat-layers` | The pre-0.1.0 version and protocol notes in `docs/deploy/upgrade.md`. | Keep the general upgrade procedure and current permission configuration rollout. |

## One contract migration

Use `packages/kernel/src/migrations/0206_pre_release_cleanup.sql` (next free number at the
implementation base if 0206 is taken). Ship it after the code slices have removed the dedicated rc
readers and writers. Verify the in-place upgrade against populated test stores, and separately
test clean installation with disposable test stores. The SQL contract deletes legacy SID tasks
(`launch_state = 'legacy'`), legacy sandbox rows, rc chat attachment rows, `tier:%` automation
grants, retired org `plugin-config:%` secrets, and markers or owed rows for the removed jobs. It drops
`file_shares.object_key`, `extension_org_configs.config` and the legacy-only schema retired by
the slices, including the obsolete file copy function and retirement/freeze ledgers. Keep
`device_instance_destructions`, which the current operation reconciler reads, as the durable
record of confirmed instance destruction. Every destructive statement has an immediately
preceding `-- capybara:allow-destructive <reason>` comment. Applied migrations stay immutable.

## Rollout for existing rc deployments

Upgrade production and the local dev stack in place, keeping the existing PostgreSQL, Redis
and object storage intact. Preserve accounts, organizations, conversations, files, and
collaboration data.

1. Stop the rc kernel replicas and device clients.
2. Correct the deployment configuration using the slice 2 pre-release findings.
3. Run the new version's normal migration chain through `0206_pre_release_cleanup.sql` on the
   existing database. The migration deletes the obsolete rc rows listed above.
4. Recreate devices on their intended providers and pair the local devices again. Check
   permission settings against the current keys and resave them.
5. In each environment, verify one newly created device and one newly paired local device
   through their normal entry points, then resume use.

Publish this sequence in the release notes accompanying slice 6.

## PR order

After approval of the spec and plan, land separate core PRs in order. Start with (1) sandbox,
managed background work, device and SDK, then (2) permission settings and the web exemption.
Follow with (3) files, shares and extension config, (4) connector and trigger recovery plus grants,
(5) replay, and (6) the schema contract and upgrade guide. The official plugins PR follows the
published SDK/device release from slice 1. Verify the published provider with the new device
before refreshing the bootstrap pin through the release workflow.

## AGENTS.md rules touched

- Pre-0.1.0 format handling, reviewed design and plan, one worktree and one issue-linked draft per
  slice. Amend each existing governing spec with the behavior change that supersedes it.
- Kernel org scope, fenced device lifecycle, transactional outbox, worker-only jobs and exact
  operation recovery. Check provider capabilities at the extension boundary.
- Immutable applied migrations, one reviewed contract migration, scoped cleanup and exemptions
  with reasons. No runtime data conversion for rc deployments.
- Current-format replay, append-only event logs, and before/after zero-drift verification.
- SDK API report and published-package changesets, with core released before the plugins changes.
- English code, comments and docs. Web copy uses en and zh i18n. Keep the existing web check and its
  red fixture, and revise its documentation when the exemption is removed.
