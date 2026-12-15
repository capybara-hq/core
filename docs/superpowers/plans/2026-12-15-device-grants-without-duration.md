# Device Grants Without Duration Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make the owner's scoped auto mode the entire device grant and stop dependent work on withdrawal.

**Architecture:** One transaction changes mode and authority, binds work to actual dependencies and records stop obligations. Protocol 10 carries command provenance and retains independent transport clocks. Reconnect reconciles outstanding control work before dispatch.

**Tech Stack:** TypeScript, pnpm, NestJS, Kysely/PostgreSQL, BullMQ outbox, device-provider@2, Next.js, Vitest.

**Spec:** [D1 design, #2050](../specs/2026-12-15-device-grants-without-duration-design.md) for #1556. Read it with this plan.

## Global Constraints

- No grant countdown, expiry, reminder, renewal or refresh. Keep reply-bound once approvals, local ceilings, explicit host consent and separate automation decisions.
- Web sign-out and timeout preserve grants and directories. Interactive answers require a live owner session. Machine logout stops locally before clearing credentials.
- Offline running work continues. No starts, including queued launches. Offline withdrawal takes effect on reconnect. Show stop pending until verified.
- Keep the 60 s service-network lease, 5 s transport proof, command timeouts, RPC leases, tag retention and placement fences. Preserve site and loopback policy.
- Use org scope, stable lock order, transactional outbox and deterministic job IDs. Keep stop delivery available during disable. Never infer stop from retirement or erasure.
- Read AGENTS.md and the applicable repository skills before edits. Use English for code and model text, en and zh for UI. Applied migrations are immutable.
- Author waves on worktrees. Release core + SDK first, matching plugins/providers next, device /10 last. No /9 adapter. Do not publish intermediate waves.

## Review Focus

- A stale tab submits auto after another tab turned it off. The earlier revision cannot restore authority (T2).
- A directory is removed then re-approved under the same path. Old work cannot inherit its new ID (T3).
- A lost stop reply arrives after re-enrollment. A new instance cannot discharge old debt (T5).
- Disconnect occurs after queueing but before spawn. Even a reconnected socket cannot replay the old launch (T8).
- A stale renewal link opens while a separate host decision is pending. Only the latter retains its timer (T9).

---

## Base and ownership

Plan base `origin/main@8fa1177db` includes #2050 and #2042. Use `git fetch origin main` and record `git rev-parse origin/main` before implementation.
Require #2050, 5.1b #2042 and Wave 3 (#2049, #2051–#2055) in the implementation base.
Check each merged commit with `git merge-base --is-ancestor <merge-sha> origin/main` using
the SHA from `gh pr view <number> --json mergeCommit`. Rebase the implementation worktree
onto that tip. Documentation can precede Wave 3 completion.

Prefixes below expand from the core root. K = `packages/kernel/src`, T = `packages/kernel/test`,
S = `packages/plugin-sdk`, D = `packages/device`, W = `apps/web`. P = `plugins` in the separate
`capybara-hq/plugins` checkout. Braces enumerate exact files.

**5.1b goes first through Wave 3.** Coordinate the following paths with executor
`cfc8f3e7` via coordinator `1847c618` before edits. For later 5.1b tasks propose D1 first
on shared files, then rebase T13/T14 onto D1. If already landed, D1 rebases and preserves
their binding checks. Record the agreed order in the ledger.

| 5.1b work | D1 overlap and limits |
|---|---|
| #2042 | K/devices/{grant-exec,grant-lifecycle,grant-worker}.ts, K/sandbox/{operation-intents,sandbox.service}.ts, T/devices/{grant-delivery,grant-enrollment}.container.test.ts, T/sandbox/exec-intents.dual.test.ts. Only remove the ack assignment from trackExec. Keep fenceCommand, receipt and acknowledgeRevocation evidence. |
| Closed codec and captures | K/extensions/isolated/codecs/device-provider.ts, T/extensions/isolated-device-wire.test.ts. Remove the refresh method on both sides of the codec. |
| #2049, #2051–#2055 | K/sandbox/provider-transports/local.ts (refreshDeadline switch), T/extensions/isolated-device-{capture,local}.test.ts, T/fixtures/plugins/isolated-device-provider/{capture.ts,expected/local.json}. Preserve frozen UUIDs, owner rules, service digests and independent fixtures. Check Docker and E2B captures for unchanged bytes. Leave transport timers, control-callback.ts and device-provider-exchange.ts intact. |
| Later T13/T14 | K/sandbox/{sandbox.service,held-operations}.ts and any forwarded control in K/extensions/isolated/{child-device-provider,codecs/device-controls}.ts once present. D1 owns admission shape. 5.1b owns bound dispatch, streams and control capacity. |

## Wave ledger

| Task | Depends on | Files | Risk | Wave | Review |
|---|---|---|---|---|---|
| T1 Expand | merged schema | SQL, migration test | high | 1 | solo, migration |
| T2 Mode transaction | current grant locks | permission profiles, owner decisions | high | 1 | solo, trust |
| T3 Withdrawal | current stop API | lifecycle, enrollment, disable, purge | high | 1 | solo, replicas and tenancy |
| T4 SDK /10 | T1–3 contracts | S, codec, local transport and captures | high | 2 | solo, wire |
| T5 Kernel cutover | T1–3 | K grant, sandbox, service and dial-in paths | high | 2 | solo, trust and replicas |
| T6 Local provider | T4–5 | P/device-local | high | 2b | solo, gateway |
| T7 Agent daemon | T4–5 | P/local-agents | high | 2b | solo, execution |
| T8 Device /10 | T4–7 | D | high | 3 | solo, execution |
| T9 Owner UI | T2, T5, T8 | W | high | 4 | solo, consent |
| T10 Audit and copy | T5 | K audit producers, docs and skills | normal | 4 | batch, history |
| T11 Drain rehearsal | T6–10 | deployment guide and rehearsal | high | 5 | solo, cutover |
| T12 Contract | T11 and completed rollout | later SQL and migration test | high | 5 later | solo, separate PR |

2b is the provider handoff after Wave 2. T12 has its own release gate. Within each wave,
dispatch disjoint paths together from recorded BASE, one worktree per task. T2/T3 use the
existing changeAuthority API. T4/T5 use the exact types below and validate together before
merging. Build T6–7 against the candidate SDK. Keep core waves 2–4 together for CI if SDK
removals break old device imports. Separate artifact publication from source integration.
Use the most capable model for each high implementation and its independent review, and
for final branch review. Batch normal work, fix Important/Critical findings before proceeding,
re-review fixes and log commits. Stage named files only. Each test command runs from its
repository root. Use existing suites unless marked new. No sleeps or per-test timeouts.

## Wave 1 — Expand and make withdrawal explicit

### Task 1: Expand storage

**Files:** Create K/migrations/0280_expand_device_grants.sql and T/migrations/0280.test.ts.
Reserve the next unused number at rebase and rename both together if 0280 is taken.

**Interfaces:** Consume 0258 and 0268. Permit NULL expiration for device_delegations and
conversation_device_directories while old writers still supply dates.

- [ ] Add a populated migration test using T/migrations/0279.test.ts as harness. Assert
  `expect(nullableColumns.sort()).toEqual(["conversation_device_directories", "device_delegations"])`
  for the two expires_at columns, old timestamps unchanged, invalid starts_at rejected.
- [ ] Run `pnpm exec vitest run packages/kernel/test/migrations/0280.test.ts`. Expect NOT NULL failure.
- [ ] Drop NOT NULL on both columns, preserve the cap for finite rows and independently
  enforce isfinite(starts_at) via a guarded named constraint. Keep indexes and forced RLS.
- [ ] Rerun the test and `pnpm check:applied-migrations --base origin/main`. Expect green.
- [ ] Commit `feat(kernel): expand device grant storage for untimed decisions`.

### Task 2: Bind auto atomically

**Files:** K/conversations/permission-profiles.{schemas,service,controller}.ts, K/conversations/conversations.schemas.ts,
K/devices/{delegations.service,owner-decisions.dto,owner-decisions.controller}.ts,
T/conversations/permission-profiles.http.test.ts, T/devices/owner-decisions.http.test.ts.

**Interfaces:** Extend PermissionSelection with optional
`deviceGrant: { scope: Omit<z.input<typeof GrantScope>, "machineId" | "epoch" | "taskRevision">, expectedRevision: number }`
for owner auto. Check the expected enrollment against the locked target and derive task revision server-side. Add `Delegations.setModeLocked(who: DeviceOwner,
input: ModeDecision): Promise<void>` with target, profile, expected profile and grant revisions
and explicit scope. Task decisions use task ID and task revision. No independent grant switch.

- [ ] Test first-message creation and profile switch on two tabs. After off, assert
  `expect(stale.statusCode).toBe(409)` and `expect(liveGrants).toHaveLength(0)`. Force a
  profile write failure and assert neither grant nor outbox intent survives.
- [ ] Run `pnpm exec vitest run permission-profiles.http.test.ts owner-decisions.http.test.ts`.
  Expect current split creation to reject initial auto or leave a separate grant.
- [ ] Route initialize, setLocked and owner grant/revoke through one transaction. Validate
  owner, enrollment, org, local ceiling, profile, exact target and both revisions before
  writing mode, grant, audit and events. Expose `stopPending: boolean` on the owner read
  from unresolved target-bound stop obligations. Keep it visible after revocation. Reject unattended inheritance and noninteractive
  widening. Keep old timed DTO only until T5 removes it in the same implementation branch.
- [ ] Rerun both suites including duplicate submit, wrong owner and task revision. Expect green.
- [ ] Commit `feat(kernel): bind scoped device access to owner mode changes`.

### Task 3: Withdraw every dependency

**Files:** Create K/devices/withdraw-authority.ts. Modify K/devices/{grant-lifecycle,owner-decisions.service}.ts,
K/conversations/conversations.service.ts, K/automations/{device-grant,automations.service}.ts,
K/dial-in/{revoke-enrollment,enrollment-permissions,machines}.ts, K/orgs/{members,orgs}.service.ts,
K/device-access/provider-intent.ts, K/sandbox/permission-ceiling-writes.ts,
K/retention/purge-batch.ts, K/runtime/maintenance.ts, T/devices/grant-{revocation,enrollment}.container.test.ts.

**Interfaces:** `withdrawAuthority(db: Db, outbox: Owed, target: WithdrawalTarget, reason: string): Promise<void>`.
Target is an org-scoped root, task, enrollment, owner, provider or org. Reuse changeAuthority,
stopBinding, stopTreeBinding and existing enrollment and host-service debt.

- [ ] Parameterize withdrawal over off, revoke, target edit, archive/end/delete/purge, task
  disable/end, logout on machine, unlink, replacement, owner/membership loss, local or remote
  ceiling reduction and org/provider disable. Assert `expect(oldDirectory.revoked_at).not.toBeNull()`,
  `expect(reapproved.id).not.toBe(oldDirectory.id)` and unrelated work unchanged.
- [ ] Run `pnpm exec vitest run grant-revocation.container.test.ts grant-enrollment.container.test.ts`.
  Expect surviving directory rights on at least one exit.
- [ ] Revoke affected delegation, directory and person-mode dependencies before cascade,
  close pending decisions, invalidate network snapshots and owe stops in the same transaction.
  Keep independent person modes on auto exit. Lock by stable ID. For bulk changes persist
  a disable fence and paged org-scoped cleanup through the outbox. Gate re-enable until
  all pages finish. Keep reduction ack checks on both maxima, epoch and revision.
- [ ] Rerun with two replicas racing disable and dispatch, duplicate page, archived root
  with descendants and web logout/timeout controls. Expect one stop per binding and no
  web logout withdrawal. Verify no cross-org writes with `pnpm check:org-filter`.
- [ ] Commit `feat(kernel): withdraw device authority on target and policy changes`.

## Wave 2 — Remove duration across the wire and kernel

### Task 4: Close the /10 contract

**Files:** S/src/{device-controls,device-provider,device-service,device-protocol,dial-in}.ts,
S/test/{device-provider-v2,device-service,device-protocol,device-protocol-operations}.test.ts,
K/ctx/device-provider-check.ts, K/extensions/isolated/codecs/device-provider.ts,
K/sandbox/provider-transports/local.ts, T/ctx/device-provider-check.test.ts,
T/extensions/isolated-device-{wire,local,capture}.test.ts, T/fixtures/plugins/isolated-device-provider/{capture.ts,expected/local.json},
S/api/plugin-sdk.api.md and .changeset/device-grants-sdk.md.

**Interfaces:** `DEVICE_PROTOCOL_VERSION = 10`. Owner command field
`authoritySource: "auto" | "once"` on ExecRequest, required at the owner boundary and
absent for non-owner providers. ServiceAdmission retains initiator and exact tree identity.

- [ ] Assert `expect(DEVICE_PROTOCOL_VERSION).toBe(10)`, accept untimed agent admission,
  reject stale deadline fields, missing owner provenance and refresh RPCs. Exercise a forged
  source against the original bound request.
- [ ] Run `pnpm exec vitest run device-provider-v2.test.ts device-protocol-operations.test.ts isolated-device-wire.test.ts isolated-device-local.test.ts`.
  Expect /9 and required agent deadline failures.
- [ ] Delete Deadline, Refresh, RefreshAck, budget helpers, refreshDeadline descriptor,
  validators, request/reply maps and local transport branch. Change debt.settled domain.
  Keep exact keys, stopTree, kill and lowerCeiling. Update independent local fixtures and
  verify captures against the new provider. Preserve RPC deadlineMs and network timing.
- [ ] Run `pnpm gen:sdk-api`, add a minor SDK changeset, rerun tests above plus
  `pnpm exec vitest run isolated-device-capture.test.ts device-provider-check.test.ts device-service.test.ts device-protocol.test.ts`.
  Expect all green after integration. Run `pnpm check:sdk-api` and `pnpm check:api-changeset --base origin/main`.
- [ ] Commit `feat(plugin-sdk): move device admission to protocol 10`.

### Task 5: Switch admission, repair and reconnect

**Files:** K/devices/{delegations.service,owner-decisions.dto,live-delegation,grant-lifecycle,grant-worker,grant-repair,grant-exec,retirement,debt-settlement}.ts,
K/db/kernel-schema.ts, K/sandbox/{conversation-directories,operation-rules,operation-intents,sandbox.service,held-operations}.ts,
K/device-access/{host-decisions,local-admissions}.ts, K/conversations/external/external-conversations.service.ts,
K/dial-in/{gateway,envelope}.ts, T/devices/{grant-fixture,grant-replica}.ts,
T/devices/grant-{delivery,lifecycle}.container.test.ts, T/devices/grant-races.dual.test.ts,
T/dial-in/{gateway.dual,envelope}.test.ts, T/sandbox/exec-intents.dual.test.ts,
T/fixtures/plugins/fake-dial-in/index.ts, T/helpers/managed-background.ts, .changeset/device-grants-kernel.md.

**Interfaces:** `bindWork` returns `Promise<{ bindingId: string }>`. `bindExec` returns
`Promise<void>`. Carry the checked auto/once source from SandboxOperationIntents.begin through
SandboxService.runAs and createHeldOperations. Reuse the same SDK shape as T4.

- [ ] Advance controlled clocks beyond 15 minutes, 24 hours and 30 days. Assert
  `expect(timedJobs).toEqual([])`, unchanged grant revision and active directories.
  Race off with baseline auto exec, queued tree and unknown start. Assert
  `expect(newInstanceReply.settled).toBe(false)` for old debt.
- [ ] Run `pnpm exec vitest run grant-delivery.container.test.ts grant-lifecycle.container.test.ts grant-races.dual.test.ts gateway.dual.test.ts`.
  Expect timed jobs and stale authorization assumptions.
- [ ] Remove expiresAt from grant DTOs, decisions, lists, live checks and directory writes.
  Omit obsolete columns from kernel types. Remove scheduleGrant, reminderAt, deadlineFor,
  installedTreeDeadline and time comparisons from lockGrant, bindWork and changeAuthority.
  Rebind only fully covered consecutive revisions of the same authority. Otherwise owe stop.
- [ ] Delete GrantWorker.timed and refresh from process, binding, prepare and receipt.
  Remove deadline, reminder and refresh scans in GrantRepair.sweep/repair. Preserve
  abandoned launch, rotation, pruning, stop retry and GrantWorker.lower/reduction.
  Remove ack writes from confirmTree and trackExec, and obsolete retirement projections.
- [ ] Bind every auto admission including baseline commands. Replace deadline-based
  person/agent branching with initiator plus current dependency, placement and revision.
  Recheck before send. Keep the #2042 first-transition evidence and require verified exact
  stopped tag or exit, or matching tree receipt. Never settle on killed-only, missing,
  unknown or too-old results. Preserve stop delivery across owner retirement and erasure.
- [ ] Use cp10 and /10/debt.complete. Only service.network consumes transportBoundMs.
  Block new dispatch for each reconnect generation until outstanding revocations, stops
  and reductions reconcile. Allow control delivery during the barrier. Reject old socket
  completions and leave ambiguous receipts pending.
- [ ] Rerun the four suites and `pnpm exec vitest run stop-evidence.container.test.ts exec-intents.dual.test.ts grant-debt.container.test.ts envelope.test.ts host-decisions.unit.test.ts`.
  Expect old instances fenced, no premature settlement and independent lease expiry.
  Add the kernel changeset and include CLI image impact per release rules.
- [ ] Commit `feat(kernel): replace grant deadlines with dependency checks and stop debt`.

### Task 6: Update the local provider in the plugins repository

**Files:** P/device-local/{package.json,README.md,src/index.ts,src/provider.ts,src/frames.ts,src/hello.ts,test/provider.test.ts,test/kernel.test.ts}
and plugins .changeset/device-local-protocol.md.

**Interfaces:** Consume T4 owner ExecRequest and exact /10 hello. Forward source unchanged.

- [ ] Assert `expect(frame.body.args.authoritySource).toBe("auto")`, /9 refusal and unchanged
  service.network proof. Reject a caller changing org, connection or command source.
- [ ] Run `pnpm exec vitest run plugins/device-local/test/provider.test.ts`. Expect legacy frames.
- [ ] Update SDK dependency and registration, remove refresh implementation and forwarding,
  retain stop controls and connection binding. Verify other providers compile against T4.
- [ ] Run `pnpm exec vitest run plugins/device-local/test` against candidate core. Expect green.
- [ ] Add plugin changeset and commit `feat(device-local): forward protocol 10 admissions`.

### Task 7: Update the local agent service in the plugins repository

**Files:** P/local-agents/{package.json,README.md,daemon/sessions.ts,daemon/trees.ts,test/daemon/admission.test.ts,test/daemon/tree-lifecycle.test.ts,test/fixtures/fake-dial-in/index.ts,test/kernel.test.ts}
and plugins .changeset/local-agents-untimed.md. Integrator owns shared pnpm-lock.yaml.

**Interfaces:** Consume T4 ServiceAdmission and TreeStop. Bind agent sessions by authenticated
tree, placement, initiator and mode. Preserve fresh host consent and person decisions.

- [ ] Assert `expect(startsAfterStop).toBe(0)` for queued, duplicate and stale launches.
  An agent session with valid identity and no deadline must run.
- [ ] Run `pnpm exec vitest run plugins/local-agents/test/daemon`. Expect missing deadline rejection.
- [ ] Remove Expiry timers, stored cutoffs, refresh handling and deadline-as-proof tests.
  Keep mode checks and durable tree tombstones. Gate queued launches on live connection.
- [ ] Rerun `pnpm exec vitest run plugins/local-agents/test`. Expect exact repeated stop
  receipts and no daemon exit. Verify provider integration before device release.
- [ ] Add plugin changeset and commit `feat(local-agents): enforce admission through tree identity`.

## Wave 3 — Device /10

### Task 8: Keep running work and fence new starts

**Files:** D/src/{deadlines,staged-session,staged-connect,staged-device,server-ops,command-log,commands/logout}.ts,
D/src/exec/{mac-operation-backend,operation-supervisor,operation-worker}.ts,
D/src/services/{ops,supervisor}.ts, D/test/{deadlines,staged-session,staged-device,operation-supervisor,service-network,network-scopes,host-services,login,command-log-v3}.test.ts,
rename D/test/server-ops-v9.test.ts to server-ops-v10.test.ts, .changeset/device-protocol-ten.md.

**Interfaces:** Use SDK /10 and `authoritySource` for logs and stop targeting only. Capture
the connection generation at admission. Pass its cancellation signal to pending launches
only. Existing running processes use their own control and timeout signals.

- [ ] Pause after enqueue and before spawn, close the connection, attempt dispatch, then
  reconnect with outstanding reductions. Assert `expect(spawnCount).toBe(1)` for the
  already running command, no new launch, and no kill until a verified revoke arrives.
  Repeat for a service tree. Check machine logout stops before credential removal.
- [ ] Run `pnpm exec vitest run packages/device/test/staged-session.test.ts packages/device/test/operation-supervisor.test.ts packages/device/test/login.test.ts`.
  Expect old deadline imports or disconnected launch failures.
- [ ] Remove installDeadline, forwarded, remaining, grant timers and refresh IPC through
  server, supervisor, worker and service paths. Keep ReceiptTiming, cp10 single-use ping
  proof for service.network, local command timeout and tag retention. Reject /9.
- [ ] Invalidate queued launches on disconnect and check generation at the last launch
  boundary. Preserve running process ownership, logs, tombstones and service identities.
  Reconcile stops before dispatch on reconnect. Never synthesize an exit on socket close.
- [ ] Run `pnpm exec vitest run packages/device/test` on supported Linux and macOS hosts.
  Confirm proof replay rejection, 60 s network cutoff, independent RPC timeout, offline
  continuity, reconnect with and without revoke, and idempotent stop receipts.
- [ ] Per the coordinator’s release-order ruling, defer the device minor changeset to a
  separate PR after the core SDK release, provider releases and T11 drain rehearsal.
  Keep the device source in the integration PR. Commit `feat(device): reconcile controls before protocol 10 dispatch`.

## Wave 4 — UI, audit and guidance

### Task 9: Make one owner decision visible

**Files:** W/src/lib/{query/owner,audit-actions}.ts, W/src/components/{Grant,OwnerSections,conversation/PermissionPicker,conversation/NewConversation}.tsx,
W/messages/{en,zh}.json, W/test/{device-approvals,permission-picker}.test.tsx, W/test/support/owner.ts.

**Interfaces:** T2 selection payload with scope and expected revisions. Read revokedAt,
scope, target and stop status. Retain expiresAt only for separate pending approvals.

- [ ] Test owner start, edit, off, revocation in a second tab and stale renewal navigation.
  Assert `expect(modeWrites).toHaveLength(1)`, no renewal action or grant clock, pending
  host timer intact and stop pending until evidence. Check both locales.
- [ ] Run `pnpm exec vitest run device-approvals.test.tsx permission-picker.test.tsx`.
  Expect split writes and duration controls.
- [ ] Replace issue-then-patch with one mutation including initial creation. Remove grant
  hours, reminder, preserve and renewal controls. Explain directory lifetime and offline
  stopping. On conflict refetch authority without replaying a widening action. Preserve
  historical audit labels and add device.delegation_scope_changed in en and zh.
- [ ] Rerun both suites plus `pnpm check:i18n` and `pnpm check:web-ui`. Expect green.
- [ ] Commit `feat(web): manage device scope through auto mode`.

### Task 10: Record transitions and remove obsolete guidance

**Files:** K/devices/delegations.service.ts, K/sandbox/rule-caps.ts, K/tools/approvals.service.ts,
T/devices/owner-decisions.http.test.ts, T/inbox/owner-notices.test.ts, T/channels/fake-im-approval.test.ts,
AGENTS.md and .agents/skills/writing-device-providers/SKILL.md.

**Interfaces:** Emit device.delegation_granted, device.delegation_scope_changed and
device.delegation_revoked from the existing decision transaction with target, scope,
revision and reason. T5 removes the expiring inbox producer. No new IM grant action.

- [ ] Assert `expect(actions).not.toContain("device.delegation_renewed")`, exactly one
  scope change per accepted edit, no expired audit or reminder and working IM web handoff.
- [ ] Run `pnpm exec vitest run owner-decisions.http.test.ts owner-notices.test.ts fake-im-approval.test.ts`.
  Expect the old renewed label on a scope edit.
- [ ] Update audit names and details and remove the directory TTL hint. Preserve once
  card expiry. Replace lifetime rules in the skill and revise AGENTS.md within budget.
- [ ] Rerun the tests and `pnpm check:agent-docs`, `pnpm check:agent-docs-budget`.
  Expect history readable and new decisions free of renewal language.
- [ ] Commit `docs: align device authorization guidance and audit terminology`.

## Wave 5 — Rehearsal, release and later contract

### Task 11: Rehearse drain before publishing

**Files:** Create docs/deploy/device-grants-cutover.md. Link from docs/deploy/release.md.
Use T/devices/grant-debt.container.test.ts and T/devices/stop-evidence.container.test.ts
for rehearsal assertions. Keep the release decision with the operator.

**Interfaces:** Input is a populated /9 deployment with T1 applied and versioned candidate
artifacts. Output is a recorded drain, release and reconnect checklist.

- [ ] Rehearse with a disconnected /9 device, pending reminder and unverified tag.
  Assert `expect(unsettledTags).toContain(tag)` after delivery without proof. Block
  cutover while any debt lacks proof or explicit retirement.
- [ ] Run `pnpm exec vitest run grant-debt.container.test.ts stop-evidence.container.test.ts`
  against the rehearsal cases. Confirm a killed-only receipt leaves stop owed.
- [ ] Document the /9 maintenance window. Quiesce new admissions and timed producers
  while retaining control workers. Enumerate live grants and directories per org, revoke
  through normal withdrawal, reset auto and drain through /9. Require exact evidence or
  recorded explicit retirement. Never extend previously timed consent.
- [ ] Reconcile queued and outbox jobs by kind. Remove only expiry, reminder and refresh
  after withdrawal. Require zero active timed grants, directories and obsolete producers.
  Preserve stop debt, enrollment debt and audit history. Fence old replicas before writes.
- [ ] Rehearse core + SDK deployment, then matched plugins/providers, then device /10
  reinstall. Verify /9 refusal during downtime and reconnect reconciliation before auto.
  Rollback after new writes requires quiescing, withdrawing and draining again.
- [ ] Verify the full sequence on a disposable deployment, record versions, counts and
  receipts, and run `pnpm verify --fast` plus touched integration and container suites.
  Commit `docs: document the device protocol 10 drain and rollout`.

### Task 12: Drop unused columns in a later PR

**Files:** Create K/migrations/0281_contract_device_grants.sql and T/migrations/0281.test.ts.
Allocate the next free number at that later branch point. Never edit T1 or applied files.

**Interfaces:** Require signed-off T11 evidence, zero legacy readers, writers or queued
duration jobs, and completion of the rollback window. No contract migration in the expand PR.

- [ ] Seed populated tables with revoked decisions, independent pending approvals and
  outstanding stop debt. Assert `expect(obsoleteColumns).toEqual([])` and unchanged
  evidence, unique live-target indexes, finite starts_at and forced org isolation.
- [ ] Run `pnpm exec vitest run packages/kernel/test/migrations/0281.test.ts`.
  Expect the expanded schema still to contain all six obsolete columns.
- [ ] Drop device_delegations_expiry_idx and obsolete time checks with guarded DDL.
  Drop device_delegations.{expires_at,reminded_revision}, conversation_device_directories.expires_at,
  device_work_bindings.{deadline,acked_revision} and device_work_dependencies.expires_at.
  Preserve revisions, revocation columns, host decisions and all independent leases.
- [ ] Rerun migration and grant lifecycle tests on clean and upgraded databases. Run
  `pnpm check:org-filter`, `pnpm check:applied-migrations --base origin/main` and
  `pnpm verify --fast`. Confirm the stop worker still reconciles pre-contract debt.
- [ ] Add the release changeset and commit `feat(kernel): contract obsolete grant timing columns`.
  Obtain independent migration review and maintainer merge in the separate PR.
