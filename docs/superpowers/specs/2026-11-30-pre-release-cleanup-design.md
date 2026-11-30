# Pre-release compatibility cleanup

Existing release-candidate deployments upgrade in place and retain accounts, organizations,
conversations, files, and collaboration data, subject to the conversation handling decision
below. This batch removes dedicated rc compatibility paths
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
| `replay-forces-compat` | After migrating stored history, remove `LegacyDevicePathsPayload` and rc renderers in `runtime/context/device-paths.ts:16–168`, the old device-paths union arm, permission-context upconversion and `readDirectories` stripping in `conversations/events.ts:312–322,466,1527`. Remove the pre-depth fallback and pre-0195 compact-origin fallback in `runtime/run-worker.ts:720,1116`. | Convertible conversations remain usable and rebuild the same model requests. The maintainer selects the handling of incompatible conversations. Current-format logs retain zero drift. |
| `legacy-compat-layers` | The pre-0.1.0 version and protocol notes in `docs/deploy/upgrade.md`. | Keep the general upgrade procedure and current permission configuration rollout. |

## Retained conversation history

Slice 5 ships `0206_normalize_conversation_history.sql` with the reader removal. Apply it
before the strict readers start, with the older replicas and device clients stopped. The
migration changes stored history once. Subsequent writes and reads use the current schema.

| Stored form | Migration decision |
| --- | --- |
| `permission_context` v1 and old scope fields | Materialize the existing reader's normalized payload. Set v1 to v2 with `sandbox: null`. For the old `scope.location` form, map `local` to `operation` and `cloud` to `instance`, preserve an explicit boundary as the reader does, and remove the filesystem read roots. Strip `sandbox.location` as the existing reader does. Preserve every canonical value used in rendering and hashing. |
| `permission_reviewed.permissionScope` and `approval_requested.command.permissionScope` | Remove `readDirectories` at those exact payload paths, preserving the remaining audit and display fields. |
| Pre-0195 compact runs and old sub-agent depths | Set `runs.compact_origin = 'manual'` only for compact runs with null origin. Preserve the existing manual `run_started` event convention and untouched ordinary and idle runs. Backfill a missing child depth from its recorded parent chain. |
| Unmarked `device_paths` | Classify conversations with roots-only, tier/isolation or auto/sandbox mode payloads, including the old string `network: "none"`, as candidates for the decision below. Even roots-only payloads render a different system line than managed paths. A managed event would also require new identity and working-root data and can change the position and metadata of the contribution. The current structured `{ kind: "none" }` network in permission context remains valid. |
| Incompatible payloads or inconsistent ancestry | Classify a conversation containing a `permission_context`, `permission_reviewed`, `approval_requested` or marked `device_paths` that fails the current schema after the applicable rewrite. Classify a child when its recorded parent chain cannot establish a depth that preserves the old reader's request. |

Report the read-only inventory for production and local dev in the design PR before
implementation approval. Publish aggregate counts only. The maintainer selects one outcome
before approving slice 1.

- **Zero candidates in both environments.** Ship only the SQL rewrite. Omit the read-only
  reason, archive event envelope, admission checks and UI prompt. The migration verifies the
  zero-candidate assumption before applying the rewrite.
- **A small count and explicit maintainer approval to delete.** The migration deletes only the
  approved population of incompatible conversations, using the identified classification and
  the required destructive-statement exemption. The migration fails if it finds candidates
  outside the approved scope. Omit the archive mechanism.
- **Otherwise.** Keep the read-only archive. Set
  `conversations.history_read_only_reason = 'incompatible_rc_history'` and the ordinary archive
  timestamp. Replace each incompatible control event in its existing sequence position with a
  display-only `archived_history_event` carrying the original type and opaque payload.
  The transcript stays viewable through ordinary access checks. The envelope stays out of
  model requests. Show an en/zh prompt to start a new conversation and refuse continuations,
  including sending, resuming, retrying and compacting, through API and worker entry points.
  Ordinary unarchive cannot clear the reason.

Verify each mechanical rewrite using synthetic histories and model requests generated by the
reader on pre-change `origin/main`. Compare the serialized model requests byte for byte before
and after migration, including after compaction. Verify the selected outcome separately.

## One contract migration

Use `packages/kernel/src/migrations/0207_pre_release_cleanup.sql` (next free number after the
slice 5 history migration). Ship it after the code slices have removed the dedicated rc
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
and object storage intact. Preserve accounts, organizations, files, collaboration data, and
conversation history according to the decision above.

1. Stop the rc kernel replicas and device clients.
2. Correct the deployment configuration using the slice 2 pre-release findings.
3. Run the new version's normal migration chain on the existing database through
   `0206_normalize_conversation_history.sql` and `0207_pre_release_cleanup.sql`. The first
   migrates retained history and the second deletes the obsolete rc rows listed above.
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
- Current-format replay and append-only runtime event logs, with a one-time migration for
  retained history and before/after request byte verification.
- SDK API report and published-package changesets, with core released before the plugins changes.
- English code, comments and docs. Web copy uses en and zh i18n. Keep the existing web check and its
  red fixture, and revise its documentation when the exemption is removed.
