# Pre-release Compatibility Cleanup Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans or superpowers:subagent-driven-development to implement this plan task by task. When using subagents, follow the repository's wave-planned-subagent-development skill.

**Goal:** Remove release-candidate compatibility code and schema before 0.1.0.

**Architecture:** Use current-format device, settings, storage, and event paths after the in-place upgrade. Remove the application dependencies before contracting the schema. Release the core SDK and device before updating the official provider.

**Tech Stack:** TypeScript, NestJS, PostgreSQL, BullMQ, pnpm, Vitest.

**Spec:** [Pre-release compatibility cleanup](../specs/2026-11-30-pre-release-cleanup-design.md)

## Global constraints

- Begin implementation after maintainer approval of the design and plan. Follow the slice order.
  Start each from current `origin/main` in one `pnpm wt:new <branch> --from origin/main` worktree
  after its prerequisite lands. Open one issue-linked draft PR per slice for maintainer review.
- Existing rc deployments upgrade in place with their PostgreSQL, Redis and object storage
  intact. Retain accounts, organizations, files, collaboration data and conversation history
  outside the scoped history deletion. Keep no rc compatibility readers or conversion
  jobs. Applied migrations stay immutable.
- Use Conventional Commits and a changeset for every published package touched. Run
  `pnpm gen:sdk-api` for SDK API changes, commit the report, and run
  `pnpm check:api-changeset --base origin/main`.
- Each slice amends its governing specs when behavior changes. Existing coverage stays focused on
  current contracts. Update checked-in unit and container test lists when tests move or disappear.
- Run `pnpm verify --fast` and `pnpm exec vitest run <changed test files>` from the relevant
  repository root for each slice. The named suites below are starting points. Add every other
  changed test file to the invocation. Record exact failures and unverified cases in the draft
  PR. Prove any new check red first and list it in `tools/checks/README.md`.
- Use English for code, comments, docs and commits. UI strings use en and zh i18n and the
  repository's terminology.

## Review focus

- An ambiguous managed start survives a worker crash. Revocation stays owed to the exact old
  incarnation until verified stop, exit, or destruction.
- An invalid permission setting still fails closed, and a stale config replica cannot admit new
  work after a publication.
- A fresh deployment with no file copy marker collects eligible blobs and protects live
  references during concurrent share refresh or file attachment.
- An unavailable connector kind can become available later. A current directed event follows
  its transactional dispatch and acceptance rules without a second dispatch producer.
- A current run replays the recorded permission and path contributions with zero drift,
  including after compaction.

Kernel file and test paths in the slices are relative to `packages/kernel/` unless qualified.

## 1. Sandbox, managed background work, device and SDK

The slice uses `0207_confirm_device_instance_destruction.sql` after the migration reserved
by #1184. It leaves existing receipts unconfirmed and adds the managed revocation retry
counter. Slice 2 converts stored permission settings in 0208. History normalization and the
cleanup contract start at 0210 and 0211, respectively. Use the next available numbers at the
implementation base if main has advanced.

- [ ] Read `writing-device-providers`, `writing-kernel-api`, `writing-tools` and `writing-web-ui`.
  Pin current exact recovery in `test/background/permission-lifetime.dual.test.ts` and
  `test/background/managed-launch.test.ts`: after a worker crash, the exact intent stays owed,
  a new generation cannot acknowledge it, an exact provider stop or confirmed destruction
  settles it, and settlement wakes at most once. Cover a lost task row with an owed intent.
- [ ] In `src/sandbox/operation-reconcile.job.ts`, settle current revoked background starts from
  the exact execution/operation result or matching `device_instance_destructions` evidence.
  Move the writer out of `LegacyRetirementStore` into the current fenced lifecycle path.
  Preserve matching by org, device, provider and generation, and preserve the outbox and
  reconciliation retry paths for uncertain outcomes. A successful deletion of a handle proves
  an end only when that provider's destroy semantics confirm it.
- [ ] Delete `src/sandbox/legacy-retirement{,.module}.ts`,
  `src/sandbox/cloud-permission-snapshot{,.module}.ts`,
  `src/infra/cli/permission-cutover.ts`, `apps/capybara/src/commands/permissions.ts`,
  `src/background/retire-legacy-tasks.job.ts` and `src/devices/legacy-cleanup.job.ts`.
  Remove registration, exports, CLI argument and dispatch entries, maintenance routes and
  obsolete sandbox lease hooks. Remove the snapshot-only owner-ceiling read and reconcile flag
  with their CLI/API/UI consumers. Retain current limits reconciliation used by device updates.
- [ ] Remove SID branches and helpers from `src/background/{store,poll.job,stop,tasks.service,finish,managed}.ts`
  and their consumers, including the task-output builtin. Keep exact launch recovery, output,
  stop, polling, terminal notifications and owner checks. Remove the retirement-only device
  API, Platform operation and web UI. Update platform parity and both locales. Replace any
  surviving provider-name decision with the capability it actually needs, such as
  `servesDialIn`. Verify all 17 occurrences of `LOCAL_RETIREMENT_PROVIDER` are gone.
- [ ] Remove the retirement feature, RPC shapes and parser branches in
  `packages/plugin-sdk/src/device-protocol.ts` and `DeviceProvider.retirement` from
  `packages/plugin-sdk/src/device-provider.ts`. Remove device
  `src/exec/retirement-journal.ts`, RPC, feature advertisement and receipt-only coverage in
  `staged-device.ts`, `server-ops.ts`, `exec/instance-binding.ts`,
  `exec/mac-operation-backend.ts` and `exec/operation-supervisor.ts`. Keep current binding safety
  checks for live or uncertain executions and journal integrity for current operation recovery.
  Test a rejected unsafe rebind and a successful exact stop without receipt publication.
- [ ] Amend permission runtime cutover §8.5, local device retirement proof, environments §4.2,
  background Bash and retained background output, and the corresponding active skill/SDK
  guidance. Regenerate the SDK report. Run the managed launch/output/stop/poll tests,
  `test/background/permission-lifetime.dual.test.ts`, `test/sandbox/mode-limits.dual.test.ts`,
  `packages/plugin-sdk/test/device-protocol.test.ts` and the changed device, CLI and web tests.
  Commit and open the draft. Record the core SDK and device releases needed by the plugins PR.

## 2. Permission settings and web response

- [ ] Read `adding-config`, `writing-device-providers`, `writing-kernel-api` and
  `writing-web-ui`. Retain tests that verify invalid stored settings fail closed and two
  replicas reject stale permission admission after a publication.
- [ ] Delete `src/config/permission-migration.ts`, `LEGACY_PERMISSION_KEYS`,
  `LEGACY_OFF_NETWORK_CEILING` and special legacy key handling in `src/config/load.ts`.
  Delete `config migrate-permissions` from the CLI's command, dispatch and help. Use the
  current config schema and its ordinary validation. Remove the obsolete conversion guidance from
  `src/config/schema.ts` and regenerate `docs/config.md` with `pnpm gen:config-docs`.
- [ ] In `test/config/load.test.ts`, add table-driven loader regressions for
  `devices.autoMode` and `devices.fullAccess` from file config and from
  `CAPYBARA_DEVICES__AUTO_MODE` and `CAPYBARA_DEVICES__FULL_ACCESS`. The ordinary
  `envOverrides` path produces both old keys and the strict `devices` schema reports
  `unrecognized_keys`. Assert startup config loading throws `ConfigError` with
  `unknown config key devices.autoMode` or `unknown config key devices.fullAccess`,
  including when the current outside-sandbox key is set alongside the old one. Assert the
  diagnostic omits the configured value. Retain the general unknown prefixed-env test and
  cover unrelated env variables and intentionally ignored prefixes with a successful load.
- [ ] Remove legacy key conversions, fallbacks and dual writes from
  `src/sandbox/device-sandbox-settings.ts`, `src/orgs/device-network-setting.ts`,
  `src/orgs/settings.service.ts` and `src/identity/settings.ts`. In
  `src/sandbox/permission-config-publication.ts` delete old projection decoding, stored-key
  conversion and snapshot pinning. Retain validated publication, startup activation, locking,
  compare-and-swap, semantic revisions and transactionally owed revocations.
- [ ] Ship `0208_convert_stored_permission_settings.sql` with slice 2. Convert the retired org
  and deployment settings and inherited device allowlist snapshots to current fields after
  stopping the old writers. Keep the common exact entries when org host allowances disagree,
  and preserve the narrower permissions. Delete
  the converted legacy settings. Test old shapes, conflicting choices, and idempotence.
  Reject old publication projections with an explicit unsupported-version scope error.
- [ ] Match the kernel GET and PATCH contract in `apps/web/src/lib/org-settings.ts`. Require
  `sandboxToolPolicy`, `deployment`, `sandboxLimits`, and `effectiveNetwork` in the API
  response. Model partial cache updates locally where needed. Remove `OLDER_KERNEL_PENDING`
  from `tools/checks/src/web-ui.ts` and revise the existing check's README entry. Run the
  existing older-kernel red fixture through the check tests. Coordinate the
  `OLDER_KERNEL_PENDING` change with batch 0 slice 0e
  ([`chore/remove-empty-ratchets`](https://github.com/capybara-hq/core/pull/1183)). The
  branches overlap in the web UI checker. The later-merging branch rebases and reruns the
  affected checker tests.
- [ ] Before release, inspect the active production configuration and effective service env
  under `/opt/capybara`, the local dev stack's configuration and effective env, and the active
  Nacos config document and any associated env overrides. Check for the two old nested keys and
  both old environment variable names, including old keys in whole-section JSON overrides.
  Record the source checked and whether each old key was present in the slice 2 PR. Record
  missing access as unverified and coordinate with the operator to finish the check before
  rollout. Report key names and presence only. Resolve any hits in the source using current
  settings before starting the new build. If the intended policy keeps devices on an
  allowlist, set `devices.network.ceiling: allowlist` explicitly.
- [ ] In production and local dev, use read-only SQL to count rows with each retired org or
  deployment key, inherited allowlist snapshots, and each publication version. Record only
  key or version labels and counts in the slice PR. If the inventory finds affected rows,
  let affected device work finish or confirm its stop before shutting down the rc replicas
  and device clients for migration.
- [ ] Amend permission config activation, approval-only profiles and the relevant settings
  guidance. Run `test/config/permission-config-activation.test.ts`,
  `test/config/permission-config-activation.dual.test.ts`, `apps/web/test/org-settings.test.tsx`
  and `test/config/load.test.ts` plus any other changed check and config tests. Commit and
  open the draft.

## 3. Files, shares and retired extension config

- [ ] Read `writing-object-store-providers`, `writing-extensions` and `writing-kernel-api`.
  In the blob-sweep suites, assert an eligible unreferenced blob is collected on a fresh
  deployment with no migration marker, and that a current share's blob survives the sweep.
- [ ] Delete `src/files/library-backfill.ts`, its startup and maintenance wiring, and its gate
  in `src/files/blob-sweep.job.ts`. Delete `src/shares/share-objects.ts` and the obsolete
  share-object delete job registration. Remove the old share key from query code and Kysely
  types. Use the blob reference and existing fenced blob deletion for current files and shares.
  Keep the retired SQL columns until slice 6.
- [ ] Drop rc chat attachments from the runtime contract. Remove the `purpose <> 'chat'`
  exception in `src/conversations/attachments.service.ts` and the `chat` member of
  `AttachmentPurpose` in `src/db/kernel-schema.ts`. The expiry sweep explicitly selects
  `skill-package`, `agent-avatar` and `read`, retaining cleanup of expired unbound read
  intents. The separate read-copy purge still handles bound read copies. Test that an expired
  unbound read intent is collected and that the expiry sweep leaves an object alone if an
  obsolete attachment row names it before the slice 6 contract runs. Slice 6 deletes those rows and removes
  the old SQL default and constraint member. The SQL cleanup deletes metadata only. It
  leaves object lifecycle to the blob and staging paths, since migrated file or blob records
  can own the same object key.
- [ ] In `src/extensions/org-config.ts` and its tests, remove assertions and comments about
  retaining the retired config column or secrets. Verify enablement, effective config and org
  overrides with current secret storage. Schedule the SQL deletion for slice 6.
- [ ] Amend the file library and file sharing specs and unified plugin config §5.4. Run
  `test/files/blob-sweep.test.ts`, `test/files/blob-sweep.dual.test.ts`,
  `test/extensions/org-config.test.ts` and changed share and config tests. Commit and open
  the draft.

## 4. Connector, trigger and grant cleanup

- [ ] Read `writing-plugins`, `writing-connectors`, `writing-extensions` and
  `writing-kernel-api`. Remove `src/catalog/template-connector-reconcile.ts`, its registration
  and startup call in `src/lifecycle/kernel-lifecycle.ts`, and the startup-only `orgsMissing()`.
  Keep the queued ensure and cursor-based sweep. Verify a template installs normally and a kind
  that becomes available later can still converge.
- [ ] In `src/automations/events/sweep.job.ts`, delete stale pending-directed selection,
  re-dispatch, give-up and their tests. Keep the current outbox dispatch, dispatch consumer,
  offer expiry, retention and coalesce recovery. Assert that the current dispatcher creates
  the expected acceptance result and a sweep does not add a second dispatch for the event.
- [ ] Remove `tier:` handling in `src/automations/{grant-rules,automations.service}.ts`
  and test fixtures. A grant must resolve under the remaining current tool, Git or network
  rules. Verify valid Git and network grants and the ordinary refusal of an unknown tool key.
- [ ] Amend plugin component management, template connector recovery, collaboration §4.7 and
  the governing automation grant specs. Run `test/catalog/template-connectors-ensure.test.ts`,
  `test/automations/acceptance.test.ts` and changed sweep/grant tests. Commit and open the draft.

## 5. Current-format replay and runtime

The design review selected the scoped deletion. The inventory in
[PR #1180](https://github.com/capybara-hq/core/pull/1180) found 36 direct matches in
production and 24 in local dev, before including descendants.

- [ ] Read `replay-evals`, `writing-migrations`, `writing-kernel-api` and
  `writing-object-store-providers`.
  Record the pre-change `origin/main` commit. Before editing, run
  `pnpm exec vitest run packages/kernel/test/evals/reconstruct.test.ts` and use that commit's
  reader and request builder to generate synthetic pre-migration request fixtures. Keep the
  same conversation, event bounds, agent version and tool specs in the before/after case.
  Cover v1 contexts, old locations and read roots, both expansion event paths, pre-0195
  manual compaction and a request after a summary boundary. Compare the serialized request
  bytes, including system, messages and tools in provider order, and verify recorded
  context hashes and event order. Keep the old fixtures confined to migration verification.
- [ ] Add `src/migrations/0210_normalize_conversation_history.sql` (next free number at the
  slice 5 base). In SQL, materialize the existing normalization for `permission_context`,
  remove `readDirectories` from the two approval event paths in the spec, set missing
  origins on compact runs to `manual`, and backfill provable child depths. Preserve
  `(conversation_id, seq)`, idempotency keys, run links and timestamps. Verify bytes against the pre-change baseline,
  including that an ordinary run's null origin and an idle run's origin are untouched.
  Rebase only a recorded sandbox digest that proves it hashed the old location-bearing
  object at the call's actual context locator. Verify the canonical digest and preserve
  unmatched digests, request bytes and other metadata. Apply these conversions to compatible
  saved eval snapshots using their own event bounds, and retain incompatible snapshots unchanged.
  Apply the migration before running the kernel with the strict readers.
- [ ] At the start of 0210, derive the target conversation IDs using the inventory's exact
  classification predicates and expand to descendants recursively. Use that same set for
  every deletion. Inspect the schema at that migration boundary. Reuse cascades for
  descendant conversations, events, runs, approvals and queue rows where present. Delete
  conversation-owned inbox items and other dependents without a cascade by their exact
  links, including permission call grants that would block an FK and their dependent rows.
  Settle outstanding work with the existing abort and revocation paths before the
  maintenance window. Soft-delete selected chats through the normal path, wait for device notices
  to drain, and follow the upgrade guide for child-only histories. Abort 0210 if a selected
  sandbox operation is unsettled or a device notice is still pending. Add
  `-- capybara:allow-destructive <reason>` immediately above every explicit deletion.
  Delete metadata and conversation reference edges only. Leave account-owned files and
  blob objects to the existing reference and sweep paths.
- [ ] Add a migration test with matching conversations, a matched child and its surviving
  parent, descendants of a match, convertible histories and unaffected histories. Assert
  exact set equality for the removed conversations and their dependent rows. Include
  inbox items, approvals, permission grants, queue rows and files/blobs referenced by
  surviving records. Prove no surviving row is deleted because of a matching title or
  similar payload. Reconstruct converted requests byte for byte from the recorded main
  baseline and verify unaffected conversations can still open and continue.
- [ ] Delete the legacy `device_paths` schema and rendering from `src/conversations/events.ts`
  and `src/runtime/context/device-paths.ts`. Read recorded permission context directly with the
  strict current schema and remove the old expansion preprocessing. Update the eval recorder
  and playback consumers and retire old-format fixtures. Keep current device-path and permission
  context rendering and hashes byte for byte.
- [ ] In `src/runtime/run-worker.ts`, use recorded sub-agent depth and require the compact run
  row's explicit origin. Exercise a manual and an idle compact run plus a nested child run.
  Keep the current event convention where omitted `run_started.compactOrigin` denotes manual
  compaction. A compact run row missing its origin fails as invalid rather than becoming manual.
- [ ] Before the release that applies 0210, stop the writers and run the read-only transcript
  export in production and local dev. Select the same candidate set and descendants as the
  migration. Save the transcripts and a manifest outside the repo in operator-only files
  under `/var/backups/capybara/0210-history/` on production and
  `${HOME}/Library/Application Support/Capybara/ops-backups/0210-history/` on local dev.
  Take a full PostgreSQL dump after stopping the writers. Verify the final manifest and export
  coverage before applying 0210. Record its exact conversation IDs and manifest location in
  the kernel database after verification. Test set equality between the old reader's export
  selection and the migration and prove that a mismatch aborts 0210. If the scope differs
  from the reviewed inventory, have the maintainer confirm it before rollout. Roll back by
  restoring the full dump and previous images.
  The release notes state the selection criteria, descendant deletion and actual export
  locations. A standalone slice 5 release uses the same stop, export and migrate order.
- [ ] Amend permission context replay, idle compaction and the replay skill. Rerun the
  reconstruction suite and `test/evals/recorded-permission-context.test.ts`,
  `test/runtime/device-paths.test.ts`, `test/runtime/permission-context.test.ts`,
  `test/runtime/idle-compaction.test.ts` and changed runtime tests. Verify zero drift on
  current-format cases. Commit and open the draft.

## 6. Schema contract and upgrade guide

- [ ] Read `writing-migrations`. Confirm all retired schema readers and writers are absent
  across production code, queue registrations and Kysely types. Use the single
  `src/migrations/0211_pre_release_cleanup.sql` (next free number after the slice 5 migration).
- [ ] Delete legacy SID task rows from `background_tasks`, obsolete `sandboxes` rows,
  `automation_grants` with `tool_key LIKE 'tier:%'`, retired org config credentials in
  `secrets` with `key LIKE 'plugin-config:%'`, `attachments` with `purpose = 'chat'`,
  and only the deployment settings, org JSON
  keys and outbox jobs owned by the removed paths. Contract the old SID columns, states and
  defaults, snapshot-only device columns, freeze and retirement-only tables, and drop
  `file_library_copy(timestamptz)`, `file_shares.object_key` and
  `extension_org_configs.config`. Drop the `attachments.purpose` default and narrow
  `attachments_purpose_check` to `skill-package`, `agent-avatar` and `read`. Require an
  explicit purpose in the Kysely insert type. Keep current records and state, especially
  `device_instance_destructions`, live operation intents and current config publication.
  Use a reason immediately above each destructive statement per the migration skill.
- [ ] Add a migration test following `test/migrations/0190.test.ts`'s migration harness.
  At the prior schema, seed obsolete rows alongside accounts, organizations, conversations,
  files and collaboration data. Apply the contract in place and verify those records are
  still available through their normal entry points and the named obsolete rows and columns
  are gone. Include a chat attachment and a blob reference to its key,
  plus rows for the retained attachment purposes. Verify the blob reference and retained rows
  survive, and that a new attachment cannot use or default to `chat`.
  Separately run the full migration chain and bootstrap with disposable empty test stores,
  then check the current device, managed task, settings and file/share entry points.
- [ ] Remove the rc-only version and protocol notes in `docs/deploy/upgrade.md`. Keep the
  general upgrade procedure and the current permission publication workflow. Put the in-place
  upgrade sequence from the spec in the release notes accompanying slice 6. Keep the existing
  PostgreSQL, Redis and storage. Cover stopping the rc replicas and device clients, correcting
  config using the slice 2 pre-release findings, exporting the selected transcripts before
  0210, migrating the existing database through the slice 5 history migration and the slice
  6 contract, publishing the deletion criteria and operator export paths,
  resuming existing devices with their saved connections and checking and resaving permissions
  under the current keys. Document when a device or connection needs recovery. In production and
  local dev, verify one existing managed device and one existing connected local device before
  resuming use. Run
  `pnpm check:migrations`, the contract migration test, and the shared verification steps.
  Commit and open the draft.

## Official plugins PR after the core SDK and device are published

- [ ] Verify the published versions required by slice 1. Use a plugins worktree based on
  its current `origin/main`, read its `AGENTS.md` and provider/extension skills, and link a
  plugins issue back to the core SDK slice. Update npm dependencies through the repository's
  normal release workflow.
- [ ] In `plugins/device-local/src/{provider,frames,pg-rows}.ts`, remove retirement attestation
  and feature decoding. Update the kernel, provider and E2E test fixtures. Keep the normal
  wire negotiation, dial-in, exact managed operations, and owner and machine fencing.
- [ ] Run the plugins fast check and changed device-local tests. Run the published-device E2E
  with `CAPYBARA_TEST_DEVICE_LOCAL_E2E` when configured and record the result or the missing
  prerequisite. Add the device-local changeset, commit and open the draft. After publication,
  use the existing release process to refresh the core bootstrap pin and verify the pair.
