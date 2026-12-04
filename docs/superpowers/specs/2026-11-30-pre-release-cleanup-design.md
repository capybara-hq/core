# Pre-release compatibility cleanup

Existing release-candidate deployments upgrade in place and retain accounts, organizations,
files, collaboration data, and conversations outside the incompatible histories listed below.
This batch removes dedicated rc compatibility paths and contracts the retired schema in one
migration. The rollout preserves current device bindings and local pairing credentials. Operators
review and resave permission settings under the current keys.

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
| `replay-forces-compat` | After migrating stored history, remove `LegacyDevicePathsPayload` and rc renderers in `runtime/context/device-paths.ts:16–168`, the old device-paths union arm, permission-context upconversion and `readDirectories` stripping in `conversations/events.ts:312–322,466,1527`. Remove the pre-depth fallback and pre-0195 compact-origin fallback in `runtime/run-worker.ts:720,1116`. | Converted conversations remain usable and rebuild the same model requests. Current-format logs retain zero drift. |
| `legacy-compat-layers` | The pre-0.1.0 version and protocol notes in `docs/deploy/upgrade.md`. | Keep the general upgrade procedure and current permission configuration rollout. |

## Retained conversation history

Slice 1 uses 0207 for confirmed destruction and the revocation retry budget, after the
migration reserved by #1184. The remaining migration numbers below use the next available
positions and move forward if main advances. Slice 2 uses
`0208_convert_stored_permission_settings.sql` to convert persisted org and deployment choices
and inherited device allowlist snapshots after the old writers stop and before the current
readers start. The conversion keeps the narrower permissions when old and current choices
disagree, closes unreadable allowlists, and removes the converted legacy settings. When
the inventory finds affected rows, let the work that uses those permissions finish or confirm its
stop before shutting down the old replicas and device clients. Permission publication accepts v3
and fails closed with an unsupported-version error for older projections.

Slice 5 ships `0210_normalize_conversation_history.sql` with the reader removal. Apply it
before the strict readers start, with the older replicas and device clients stopped. The
migration changes stored history once. Subsequent writes and reads use the current schema.

| Stored form | Migration decision |
| --- | --- |
| `permission_context` v1 and old scope fields | Materialize the existing reader's normalized payload. Set v1 to v2 with `sandbox: null`. For the old `scope.location` form, map `local` to `operation` and `cloud` to `instance`, preserve an explicit boundary as the reader does, and remove the filesystem read roots. Strip `sandbox.location` as the existing reader does. Preserve every canonical value used in rendering and hashing. |
| Recorded sandbox digest | When an old `sandbox.location` contributed to a recorded model call's digest, replace only a digest that equals the old object's digest at the call's verified request boundary. Use the normalized object's digest. Preserve unmatched digests and all other request metadata. |
| `permission_reviewed.permissionScope` and `approval_requested.command.permissionScope` | Remove `readDirectories` at those exact payload paths, preserving the remaining audit and display fields. |
| Pre-0195 compact runs and old sub-agent depths | Set `runs.compact_origin = 'manual'` only for compact runs with null origin. Preserve the existing manual `run_started` event convention and untouched ordinary and idle runs. Backfill a missing child depth from its recorded parent chain. |
| Unmarked `device_paths` | Select conversations with any unmarked shape, including roots-only, tier/isolation, auto/sandbox mode and the old string `network: "none"`. Even roots-only payloads render a different system line than managed paths. The current structured `{ kind: "none" }` network in permission context remains valid. |
| Incompatible payloads or inconsistent ancestry | Select a conversation containing a `permission_context`, `permission_reviewed`, `approval_requested` or marked `device_paths` that fails the current schema after the applicable rewrite. Select a child when its recorded parent chain cannot establish a depth that preserves the old reader's request. |

Saved eval cases store independent event copies. Convert compatible copies with the same rules
using each case's own request range, even when the source conversation is gone. Keep incompatible
copies unchanged for inspection. The strict reader reports `eval.snapshot_invalid` when
replaying an incompatible copy.

The maintainer selected deletion of the incompatible conversations identified by the read-only
inventory in [PR #1180](https://github.com/capybara-hq/core/pull/1180). The inventory found
36 direct matches in production and 24 in local dev, before expanding to descendants. In 0210,
use the same classification predicates as the inventory and recursively include descendants
of each match. Delete the resulting conversation metadata and dependent rows, including
events, runs, inbox items, pending messages and approvals. Use foreign-key cascades where
defined and remove the remaining owned rows in dependency order. Preserve unrelated
conversations and shared data. Every explicit deletion has an immediately preceding
`-- capybara:allow-destructive <reason>` comment.

Files and blobs stay under their current reference and sweep paths. The migration removes
conversation metadata and its reference edges only. It issues no object-store deletes and
leaves account-owned file rows and objects shared with surviving records available.

With writers stopped and before applying 0210, export the transcripts for that same deletion
set, including descendants, using read-only queries. Keep the exports outside the repository
under `/var/backups/capybara/0210-history/` on the production host and
`${HOME}/Library/Application Support/Capybara/ops-backups/0210-history/` on the local dev
host. Store the transcripts and manifest in operator-only files. After verification the exporter
records the exact conversation IDs and manifest location in `capybara._history_export_0210`, in
a separate write transaction. 0210 compares the SQL deletion set against that receipt and aborts
on any difference. An empty deletion set can proceed without a receipt. It also aborts when a
selected history owns unsettled sandbox operations or pending conversation deletion notices.

Before stopping writers, soft-delete eligible candidate chats through the ordinary deletion
path and wait for their device notices to drain. For a child-only deletion, preserve its parent
and clear the affected device service state as described in the
release notes (`docs/releases/pre-release-cleanup.md`, removed once every deployment passed it). Take a full
PostgreSQL dump after stopping writers and before applying 0210. Rollback restores that dump and the
previous images, since 0210 also rewrites retained history. Confirm operators can retrieve the
export and publish the criteria and actual export locations in the release notes.

Verify each mechanical rewrite using synthetic histories and model requests generated by the
reader on pre-change `origin/main`. Compare the serialized model requests byte for byte before
and after migration, including after compaction. Verify that only the selected data is
deleted and that unaffected conversations still open and continue.

## One contract migration

Use `packages/kernel/src/migrations/0211_pre_release_cleanup.sql` (next free number after the
slice 5 history migration). Ship it after the code slices have removed the dedicated rc
readers and writers. Verify the in-place upgrade against populated test stores, and separately
test clean installation with disposable test stores. The SQL contract deletes legacy SID tasks
(`launch_state = 'legacy'`), legacy sandbox rows, rc chat attachment rows, `tier:%` automation
grants, retired org `plugin-config:%` secrets, and markers or owed rows for the removed jobs. It drops
`file_shares.object_key`, `extension_org_configs.config` and the legacy-only schema retired by
the slices, including the obsolete file copy function and retirement/freeze ledgers. It drops
the 0210 receipt after its guard has run. The verified manifests remain outside the database.
The contract refuses to remove live file or share metadata left uncopied by 0191 and transfers
any pending directed event still owed only by a retired sweep job to the current dispatcher. Keep
`device_instance_destructions`, which the current operation reconciler reads, as the durable
record of confirmed instance destruction. Every destructive statement has an immediately
preceding `-- capybara:allow-destructive <reason>` comment. Applied migrations stay immutable.

## Rollout for existing rc deployments

Upgrade production and the local dev stack in place, keeping the existing PostgreSQL, Redis
and object storage intact. Preserve accounts, organizations, files, collaboration data, and
conversation history outside the deletion set.

1. Check the deployment configuration against the slice 2 pre-release findings.
2. Preview the export, settle selected work, soft-delete eligible chats and confirm device
   cleanup while the rc kernel and relevant device clients are running.
3. Stop all writers, take and verify a full PostgreSQL dump, then write and verify the final
   transcript export and receipt as described above.
4. Run the new version's normal migration chain on the existing database through
   `0208_convert_stored_permission_settings.sql`, `0210_normalize_conversation_history.sql`
   and `0211_pre_release_cleanup.sql`. The migrations preserve stored permission restrictions,
   convert retained history, and delete the selected conversation metadata and other obsolete rc
   rows.
5. Resume existing devices and start upgraded local clients with their saved connections.
   Review permissions under the current keys and follow the release notes for any device or
   connection that needs recovery.
6. In each environment, verify one existing managed device and one existing connected local
   device through their normal entry points, then resume use.

Follow the release notes accompanying slice 6 (`docs/releases/pre-release-cleanup.md`, removed once
every deployment passed it).

## PR order

After approval of the spec and plan, land separate core PRs in order. Start with (1) sandbox,
managed background work, device and SDK, then (2) permission settings and the web exemption.
Follow with (3) files, shares and extension config, (4) connector and trigger recovery plus grants,
(5) replay, and (6) the schema contract and upgrade guide. The official plugins PR follows the
published SDK/device release from slice 1. Verify the published provider with the new device
before refreshing the bootstrap pin through the release workflow.

## AGENTS.md rules touched

- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
- Pre-0.1.0 format handling, reviewed design and plan, one worktree and one issue-linked draft per
  slice. Amend each existing governing spec with the behavior change that supersedes it.
- Kernel org scope, fenced device lifecycle, transactional outbox, worker-only jobs and exact
  operation recovery. Check provider capabilities at the extension boundary.
- Immutable applied migrations, one reviewed contract migration, scoped cleanup and exemptions
  with reasons. No runtime data conversion for rc deployments.
- Current-format replay and append-only runtime event logs, with a one-time migration for
  retained history and before/after request byte verification.
- SDK API report and published-package changesets, with core released before the plugins changes.
- English code, comments and docs. Web copy uses en and zh i18n. Keep the existing web check and its
  red fixture, and revise its documentation when the exemption is removed.
