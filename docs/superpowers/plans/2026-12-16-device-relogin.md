# Local Device Re-login Implementation Plan

> **For agentic workers:** Use superpowers:executing-plans for these ordered tasks. Steps use checkboxes for tracking.

**Goal** — Preserve the original enrollment until its computer has verified shutdown and durably staged the replacement.

**Architecture** — Browser approval pins the predecessor. A single PostgreSQL row decides the outcome. The existing login command publishes or recovers the matching local generation.

**Tech Stack** — TypeScript, NestJS, PostgreSQL, Redis, Next.js, Vitest.

**Spec** — [Reviewed re-login design](../specs/2026-12-16-device-relogin-design.md) at `b40c73623`, #1556. Plan review precedes implementation.

## Global Constraints

- Keep /10, the existing browser selection and one-time polling. No new daemon, recovery command, migration between computers, distributed commit or background repair.
- Only the matched CLI may replace an existing personal local target. Keep other providers unchanged. Secrets stay out of URLs, logs, audit, browser, errors and operation indexes.
- Read the area skills for migrations, kernel API, device providers and web UI before their tasks. Review migration and enrollment transactions independently. Keep intermediate commits off deployment.
- Retain decisions through ordinary sign-out, retirement and reversible org deletion. Permanently erase the whole row on account or org purge, whichever comes first. Never copy the link into receipts, jobs, audit, logs or tombstones.
- Use org-scoped transactional writes and the existing outbox. Restrict marked `asPlatform(reason)` reads to deployment-wide checks. Use PostgreSQL locks inside transactions, never Redis locks.

## Dependency order

The separate [`2026-12-18-device-logout-accident-model.md`](2026-12-18-device-logout-accident-model.md)
plan (superseding the unmerged `device-logout-stop` draft) owns selection (1),
durable writes and the operation record (2), cross-process ownership (3),
reconciliation, confirmation and cold inspection (4), logout and interrupted
removal (5). Store this plan's operation as the record's `relogin` field.
Build Tasks 1–3 on #2133 (`6ef6ab7de`, an ancestor of `origin/main`) plus current
`origin/main` (`4e70a9762`). Use `febb6d4a6` only as prior art. Do not merge the
private implementation.

Each gate is test-first: commit the failing tests, show the named assertion red
for the stated reason, then add the implementation until green. Order and blocks:

| Gate | Scope | Runs | Blocks |
| --- | --- | --- | --- |
| 1A | Combined catalog and erasure map | After Task 1's migration, ownership and shared-guard commits | 1B, 1C, Task 2 |
| 1B | Retirement and offboarding cancellation | After 1A (calls Task 1's `cancelDeviceProposals`) | Task 2 merge, 1D |
| 1C | Purge before parents | After 1A, parallel to 1B (disjoint files; shared guards live in Task 1) | Task 2 merge, 1D |
| 1D | Two-replica races and rollback | Tests committed after Tasks 1 and 2 without 1B or 1C; green after both | Task 4 and publication |

Keep the schema and catalog commits together through review. Task 4 and
publication stay blocked until all four gates pass. Before Task 4 require
the reviewed Linux and macOS ownership, durable inventory, failure handoff and
post-unlink discovery mechanisms from local tasks 1–5. Exercise those contracts
in isolation first with real replacement frozen. This plan owns login and
generation publication. Local logout owns conditional deletion and interrupted
removal using the same generation selector.
Join both implementations for Task 5 below and local task 6. Neither ships alone.

Use one canonical root and device lock and one durable operation index independent
of credential presence. Logout intent excludes staging, finish and publication.
Replacement intent excludes logout before uninstall or stop, both logout gates
and post-unlink completion. Both exclude ordinary start, service restart and
competing writes across crashes. Missing required proof or conflicting intents
block both. Neither path clears the other's intent. If these contracts cannot
be met, stop integration for design review.

## Review Focus

1. A stale browser tab cannot replace a different machine on refresh (Task 2).
2. A retired device can prove a decision only while its owner mapping survives (Task 1, gates 1A–1D).
3. A first-login response can disappear after issuance (Task 3).
4. An absent marker after failed directory sync cannot reopen admission (Task 4).
5. A pending attempt on one device must leave siblings usable (Task 5).

---

Paths below use K for `packages/kernel`, D for `packages/device` and W for
`apps/web`. Run each command from the repository root before implementation
and again after it. Require the named assertion to fail first and the whole
focused suite to pass afterward. Use controlled barriers and injected failures.

### Task 1 — Persist and serialize one decision

K `src/migrations/0287_device_relogin.sql`, `src/dial-in/relogin-ownership.ts`,
`src/db/kernel-schema.ts`, `src/dial-in/{relogin,machines,revoke-enrollment}.ts`,
`src/devices/devices.service.ts` and `src/erasure/device-cleanup.ts` (shared guards only),
`test/dial-in/relogin.dual.test.ts`, `test/container-tests.json`.

- [ ] Recheck `git ls-tree --name-only origin/main:packages/kernel/src/migrations`.
  At `4e70a9762` the maximum is `0286_device_public_network.sql`. Take 0287
  or the next free number above the integration maximum if it advances, and
  rename the file and every reference together. Never fill 0285 or edit applied
  SQL. If the private migration reached a persistent target, stop for ledger
  reconciliation.
- [ ] Add `requires locked personal ownership for both finish modes`. Remove
  membership and machine history after cancellation or commit. A verified
  soft delete returns the same IDs and `current=false`, repeated reads never issue.
  For missing, nonpersonal,
  foreign or conflicting mappings expect `device_sign_in.code_invalid` and
  byte-identical pending or terminal evidence, even on expiry. With no decision
  expect the same error and zero insertions even if machine history survives
  (an erased outcome is unknown and is never rebuilt from history).
- [ ] Add the dual test to the container list. Race commit against resolve in
  both lock orders across replicas using seeded pending rows and the internal
  service. Assert `expect(second.outcome).toBe(first.outcome)`
  and exactly one new machine and connected audit only for committed. Hold a
  waiter past expiry, delete Redis state and repeat with a revoked session.
  Check cross-org refusal, two proposals for A, concurrent logout, sign-out,
  legacy fence, wrong credential and forced zero-row revocation with no partial writes.
- [ ] Run `pnpm exec vitest run packages/kernel/test/dial-in/relogin.dual.test.ts`.
- [ ] Create one forced-RLS table `device_relogin` with unique candidate hash
  and code digest, org, device, predecessor A, outcome and nullable successor.
  Use `candidate_hash` PK, `code_hash` UNIQUE, only `org_id` FK to `orgs(id)`
  ON DELETE CASCADE, text `device_id`, UUID `predecessor_id` and `successor_id`.
  Require a distinct successor exactly when committed. Store owner, session, provider,
  program facts and deadline only while pending. Strip approval data on transition.
  Require all five approval fields while pending and none otherwise. Enable
  and force `org_scope` via `rls_admits(org_id)` for reads and writes.
  Retain the seven terminal fields until permanent erasure.
- [ ] In `relogin-ownership.ts` share
  `cancelPending(db: KernelSchemaDb, orgId: string, deviceId: string, candidateHash: string): Promise<boolean>`
  within the caller's transaction. Require the locked personal device, including
  soft deletes, then lock and reread the decision. Verify org, device, owner,
  surviving session and machine links (gate 1C) before clearing evidence.
  Only pending becomes cancelled, nulling `account_id`, `session_id`, `provider`,
  `machine` and `expires_at` together. Return false for a verified prior winner.
  Reject unverifiable rows unchanged. Guard owner changes, ID reuse and physical
  removal while any decision survives.
- [ ] Also land here every piece gates 1B and 1C share, so they stay parallel and
  each only adds its own calls. Add
  `cancelDeviceProposals(db: KernelSchemaDb, orgId: string, deviceIds: readonly string[]): Promise<void>`
  over `cancelPending` (ascending device ID, then hash order). Add the
  parent-removal guard: `device_relogin` in `scopedDeviceReferences` and the
  emptiness recheck in locked device removal, including `eraseHistoricalMachine`,
  before any ownership mapping is lost. Cover them in `relogin.dual.test.ts`.
- [ ] Implement `finish(input: FinishInput): Promise<Decision>` in `relogin.ts`.
  Both modes require org, device and candidate. Only commit requires original.
  Serialize with sign-out. Take org fence and row, then membership and account
  for eligibility, device, decision and enrollment under existing authority
  locks. Recheck after every wait. Require verified ownership for either mode,
  independent of live eligibility. Read a verified winner unchanged. Resolve
  cancels pending even after session expiry. Use the same operation on elapsed
  deadlines at finish and subsequent approval for that device. No timer deletion.
  Missing decision means unknown. Reject it and unverifiable ownership alike.
- [ ] For pending commit revalidate the spec's session, owner, membership,
  `agents.use`, live personal target, enabled provider, protocol, deadline and settlement checks. Require active A and its
  credential hash. Pass expected A and staged hash to issuance. Require the
  revoked ID to equal A before insertion. Roll back on mismatch or no-op.
  Commit withdrawal, debt, reset, successor, audit, outbox and conditional
  `pending → committed` together. Persist cancellation before replying too.
  Return `{outcome, deviceId, predecessorId, successorId, current}` with current
  computed under lock for A or the successor on every call. A retired target is always false. Never reissue.
- [ ] Rerun the dual suite and `pnpm check:org-filter`. Commit as
  `feat(kernel): serialize device replacement decisions`.

### Gate 1A — Review the combined catalog

K `test/migrations/device-relogin.test.ts` (create), `src/erasure/org-catalog.ts` and
[the erasure map](2026-12-03-erasure-deletion-map.md).

- [ ] Write `accepts exactly the reviewed combined PG17 catalog`. On isolated
  PostgreSQL 17 compare fresh install, upgrade via `migrateThrough(url, "0286")`
  and repeat migration. Require identical schema and journal, one new migration
  on upgrade, zero on repeat and `orgCatalogDrift(db) === undefined`. In
  `enforces decision shape and org isolation` reject duplicate hashes, partial
  approvals, invalid successors and foreign writes. Verify both RLS flags,
  policy, indexes, constraints and invisible foreign reads under enforcement.
  Keep the catalog test a separate `it` from the shape and RLS test, so neither
  can fail first for the other's reason.
- [ ] Run `pnpm exec vitest run packages/kernel/test/migrations/device-relogin.test.ts`.
  The red is the `accepts exactly the reviewed combined PG17 catalog` assertion
  `orgCatalogDrift(db) === undefined`, which returns `schema-drift` against the
  0286 pin `eb82d347094c4113d81d78679fc59ce1`. The shape and RLS test runs
  against the already migrated table and must pass at this step; if it fails,
  fix Task 1's migration, not the catalog.
- [ ] Before changing any fingerprint, extend and review **Org purge** and
  **Account erasure** in the map for all twelve fields, non-FK links, incoming
  references, explicit purge order and residuals. Review the actual combined
  PG17 relation, column, PK, UNIQUE and inbound/outbound FK delta against it.
  Only then pin the single reviewed value and update the stale "after 0282"
  comments in `src/erasure/org-catalog.ts` (the header at l.4 and the 0282 note
  at l.78-80) in the same commit to name the new migration. Keep decisions outside
  `src/erasure/device-discard.ts`'s debt projection and preserve drift refusal.
- [ ] Preserve `test/migrations/migrate-through.ts`'s inclusive 0285 cutoff
  (ends at 0284), offline 0286 and permission publication fixtures. Rerun the
  new suite and `pnpm exec vitest run packages/kernel/test/{migrations/{0231,0232,device-erasure,device-public-network,device-public-network-owner},config/permission-config-activation.dual,extensions/{isolated-usage,revision-grants},erasure/{account-batches,org-batches}}.test.ts`.
  Require clean acceptance and rejection of unknown tables and new cascades.
  Run `pnpm check:migrations` and `pnpm check:applied-migrations --base origin/main`.
- [ ] Commit `feat(kernel): register replacement decisions in the erasure catalog`.

### Gate 1B — Cancel in the retiring transaction

K `src/devices/devices.service.ts` (calls only), `src/orgs/offboarding.ts`,
`test/devices/relogin-retirement.test.ts` (create) and `test/orgs/{offboarding,offboarding-outbox}.test.ts`.

- [ ] Write `retirement cancels every pending proposal and preserves winners`
  and `offboarding sweeps old soft deletes without expanding stop targets`.
  Exercise `removed`, `left` and `directory`, expired and unexpired rows, a
  committed winner, a cancelled row and unrelated owners. Assert Task 1's
  five nulls, unchanged winner IDs, no new debt receipts and exactly the old
  destroy and stop jobs. Leaving an org cancels in the same transaction as the membership change; a
  later resolve on the soft-deleted device returns `current=false`.
  Sign-out alone retains decisions. Reversible org
  deletion fences issuance without purge and restore cannot revive cancellation.
- [ ] Write `rolls back retirement and offboarding after cancellation`. Throw
  before commit and compare membership, device, approval, audit and outbox
  with the original snapshot. Retry once and require one effective transition.
- [ ] Run `pnpm exec vitest run packages/kernel/test/{devices/relogin-retirement,orgs/{offboarding,offboarding-outbox}}.test.ts`.
  Expect surviving pending rows.
- [ ] Call Task 1's `cancelDeviceProposals`. In `DevicesService.retireLocked` and `offboard`
  lock all affected personal devices in ascending ID order before decisions
  in hash order. In offboarding split the locked owner set including old soft
  deletes from the live subset used for existing effects. Cancel before losing
  evidence within the same transaction. Never call root finish from cleanup.
- [ ] Rerun all three suites green. Commit `feat(kernel): cancel pending replacements on retirement`.

### Gate 1C — Purge before removing ownership evidence

K `src/erasure/{relogin,account-worker,account-batches,account-residual,org-rules,org-batches,org-worker}.ts`,
`test/erasure/{account-batches,org-batches}.test.ts`.

- [ ] Write `erases 129 decisions before parents in either purge order` for
  both workers as first mover. Mix 43 of each outcome, reverse device ID
  versus hash order, include former memberships, retired devices and tombstoned
  orgs. Assert 128 then 1 then 0 across restart, parents intact through both
  pages, exact remaining hash, no copied identifiers, unchanged unrelated org
  and owner outside scope, unchanged discard counts and no duplicate effects.
- [ ] Write `finds pending accounts without devices or sessions` and
  `blocks either account when A names B's session`. Delete consistent pending
  orphans directly even with both parents absent. A reverse-only match blocks
  before either session or decision disappears. Test both account orders.
- [ ] Write `rejects incoming and outgoing foreign ownership links`. Vary org,
  device and owner for devices, A and successor, including historical machines
  on surviving devices hidden by RLS. Assert no conflicting evidence removed
  by either purge, expiry, resolve or retirement. Missing history alone is safe.
- [ ] Write `blocks account completion on unattributable terminal rows` for
  both terminal outcomes. Preserve the orphan, refuse recovery and block
  account completion until reconciled or explicitly purged by its org. An org purge deletes
  unattributable terminal rows only within its own org scope and never clears
  another org's blocker; the account-completion block stays.
  In `detects late decisions before parent deletion and final receipts` insert
  direct, reverse, device-derived and unmapped survivors separately at the
  applicable gates. Require `account-reference-device_relogin` or
  `device_relogin` respectively and no completion receipt.
- [ ] Run `pnpm exec vitest run packages/kernel/test/erasure/{account-batches,org-batches}.test.ts`.
  Expect skipped rows or premature parent deletion.
- [ ] In erasure `relogin.ts` add
  `purgeReloginPage(db: KernelSchemaDb, orgId: string, accountId: string | null): Promise<{ removed: number; blocked?: string }>`.
  Require request generation, admission fence and locked org row. For a disabled
  account with `erasure_requested`, union owned personal devices (all outcomes,
  including old deletes), direct pending account and reverse session owner
  matches in that org. Null means direct org scope including parentless rows.
  Check both directions of all surviving bindings deployment-wide before
  clearing evidence, including incoming machine and device links. Block
  conflicts and account sweeps with unmapped terminals. Never infer an owner.
- [ ] Discover the first 128 distinct candidates by ascending hash without
  row locks. Lock every surviving page device by ascending ID, then decisions
  by ascending hash including orphans. Recheck after waits and repeat selection
  under lock. Compare the full set, required locks, mappings, scope, ownership
  and outcomes. On change roll back the transaction including progress and
  rediscover from the start. Never lock a device from a locked decision.
  Delete whole verified rows directly in org scope, without prior cancellation.
  Commit progress atomically and repeat from the first remaining hash.
- [ ] Call from `AccountErasure.orgBatch` across every org before generic
  rules and `AccountDeviceCleanup.batch`. Return after each nonempty page.
  Rely on Task 1's `scopedDeviceReferences` entry and parent-removal guard.
  Add `reloginAccountResidual(db: KernelSchemaDb, accountId: string): Promise<string | undefined>`
  covering all paths above before platform session deletion in
  `accountErasureBatch` and in `accountResidual` at serializable `finishAccount`.
- [ ] Add direct `device_relogin` ordered by `candidate_hash` to `rowRules`
  before `device_machines` and `devices`. After irreversible destruction gates
  route it through the page helper in `eraseOrgBatch`, bypassing generic
  mutation. Preserve late blockers, locked `orgResidual`, receipt transaction,
  destruction proofs and debt checks. Never rely on cascade or empty joins.
- [ ] Add `holds device locks by ascending id before decision locks by ascending
  hash` on one replica: seed devices and decisions with opposite orders, park the
  page at its first decision lock and assert the held `pg_locks` sequence (or an
  injected order probe in the page helper). A reversed order must turn it red
  here, before 1D.
- [ ] Rerun both suites green, plus `pnpm check:org-filter`. Only the
  deployment-wide incoming-link survivor reads use `asPlatform(reason)` with the
  `// org-filter: deployment-wide ...` marker; the deletes stay org-scoped.
  Commit `feat(kernel): purge replacement decisions before their parents`.

### Gate 1D — Race both replicas at real lock barriers

K `test/dial-in/relogin-erasure.dual.test.ts` (create), `test/container-tests.json`.
Needs Task 2's approval and finish routes. Commit these tests first on a branch
that has Tasks 1 and 2 but neither 1B nor 1C; they merge after both.

- [ ] Write `serializes approval, commit and resolve against retirement,
  offboarding and purge`. Use the dual-replica helpers of
  `@capybara-hq/testing` and the kernel-local IPC barriers in
  `packages/kernel/test/devices/grant-replica.ts`, with the `barriers()` pattern
  of `packages/kernel/test/devices/grant-races.dual.test.ts` (the testing package
  has no advisory-lock barrier helper; if sharing needs extraction, create
  `packages/kernel/test/devices/barriers.ts` (create) and import it from both).
  Park replica 1 on a named barrier (device lock, decision lock, page
  discovery, post-delete) and run the competitor on replica 2. Cover approval,
  commit and resolve against ordinary retirement, `removed`/`left`/`directory`
  offboarding, account purge and org purge, in both orders. Assert exactly one
  durable outcome, a cancellation beating a late commit already in flight, no
  second issuance, one successor at most and unchanged unrelated owners.
- [ ] Write `purge pages survive a changed candidate set`. Seed 129 rows with
  hash order opposite to device ID order. Add and remove rows during a lock wait.
  Assert the transaction rolled back with its progress, rediscovery from the
  start, device locks taken in ascending ID before decision locks in hash order
  (inspect `pg_locks` at the barrier) and no skipped survivor.
- [ ] Write `device cleanup cannot strand a decision`. Race device cleanup and
  historical machine erasure against each purge. Assert the parent survives
  while any decision remains and no worker leaves an unattributable row.
- [ ] Write `account and org purge drain shared rows once`. Race the two purges
  with each other from both first-mover orders. Assert the loser rechecks its
  scope, recreates nothing and duplicates no audit, outbox or receipt.
- [ ] Write `rolls back after cancellation and after page deletion`. Inject a
  throw after cancellation and one after the page delete, before commit. Assert
  the snapshot of decisions, devices, memberships, audit and outbox equals the
  original and one retry produces one effective transition.
- [ ] Write `reports unknown after purge and never reissues`. After each purge,
  call both finish modes twice on each replica. Expect `device_sign_in.code_invalid`,
  zero rows, zero machines and no outbox. Task 5 covers the CLI side.
- [ ] Run `pnpm exec vitest run packages/kernel/test/dial-in/relogin-erasure.dual.test.ts`.
  On the branch without 1B and 1C record red: lost cancellation (a late commit
  beats retirement) and skipped rows (a purge page leaves survivors). After
  merging both, show an injected-fault red: removing the locked recheck after
  the barrier in the purge page (or in `cancelPending`) must turn
  `purge pages survive a changed candidate set` or `serializes approval, commit and
  resolve against retirement, offboarding and purge` red, then restore it. Add the file to the container list, rerun
  green with `pnpm check:test-portfolio`, and commit
  `test(kernel): race replacement decisions against retirement and purge`.

### Task 2 — Defer existing-device confirmation

K `src/dial-in/{auth.controller,auth.service,auth.module,dto,machines,relogin}.ts`,
`src/platform/exclusions.ts`, `src/infra/throttler/named-throttlers.ts`,
`test/dial-in/{auth,machines,relogin.dual}.test.ts`, `test/identity/public-routes.test.ts`
and the direct enrollment fixtures in `test/devices/grant-*`.

- [ ] Add `never recreates a decision from a stale poll or approval`. After
  cancellation or purge replay cached state and both finish modes. Expect
  the retained winner or `device_sign_in.code_invalid` respectively, zero new
  rows and no issuance. In `omits outsideSandbox from both grants` require
  `Object.hasOwn(grant, "outsideSandbox") === false` for immediate and pending
  even with legacy settings. Preserve #2133 HELLO and network patch rejection.
- [ ] Test old and direct confirm, swapped session, stale A after refresh,
  two claims, failed parking, lost poll and both finish modes. Assert
  `expect(activeMachineId).toBe(A)` through approval and delivery. Check
  that a pending secret cannot connect and a fresh name still creates once.
  Lose a poll, expire the proposal, then confirm another code for that device.
  Verify only expired pending rows become minimal cancelled decisions.
  Race this with finish and preserve the first durable terminal outcome.
- [ ] Run `pnpm exec vitest run packages/kernel/test/dial-in/auth.test.ts`.
- [ ] Add throttled `POST /api/v1/device/authorize-local` binding deferred
  support to the code. For existing local choices bind a per-selection opaque
  reference to the displayed A, code, session, account, org, provider and device
  in expiring Redis review state. Confirm must claim once and match that snapshot
  under Task 1 locks with live eligibility and exactly the reviewed active A.
  Apply Task 1 expiry handling before recording the new proposal.
  Reject unbound existing-local issuance at the service boundary.
- [ ] Insert pending before parking. Poll once with an explicit replacement
  discriminator, candidate, expected A and connection settings. Never abandon
  an issued machine on this path. For creation keep normal park and return
  `{deviceId: issued.deviceId, machineId: issued.machineId}` to the browser.
  Never look up a later active machine to populate that result.
- [ ] Wire one throttled `POST /api/v1/device/finish` with strict commit and
  resolve DTO variants to Task 1. Apply secret redaction and human exchange
  exclusions for both new routes. Rerun the suite and `pnpm check:platform-ops`.
  Commit as `feat(kernel): defer existing local device issuance`.

### Task 3 — Show the reviewed and issued identities

W `src/lib/{device-sign-in,query/device-sign-in}.ts`,
`src/app/(auth)/devices/link/view.tsx`, `src/app/(app)/devices/[id]/view.tsx`,
`src/components/DeviceIdentity.tsx`, `messages/{en,zh}.json`,
`test/device-link-page.test.tsx`.

- [ ] Add `keeps an unverifiable replacement separate from lost creation`.
  In both locales show the reviewed identity and reconciliation guidance on
  uncertainty, with no claim of issuance, automatic retry or fresh-device advice
  for replacement. Keep the #2133 network controls and no-partial-rename checks.
- [ ] Test two tabs and changed choices. Assert the submitted reference belongs
  to the displayed A. Check pending instructions and first-login loss with a
  successor displayed in Devices. Assert `expect(shownMachineId).toBe(issued.machineId)`.
- [ ] Run `pnpm exec vitest run apps/web/test/device-link-page.test.tsx`.
- [ ] Invalidate stale selection on refresh. Render pending approval separately
  from completed creation. On lost first delivery or failed install compare
  confirmation org, device and issued machine ID with Devices. Direct the owner
  to sign out only that verified unused exact match, verify revocation, then
  create a fresh ID. Missing confirmation, mismatch or uncertain use requires
  reconciliation. No automatic revoke, name matching or fallback to creation.
- [ ] Rerun the suite and `pnpm check:i18n`. Commit as
  `feat(web): distinguish device approval from issuance`.

### Task 4 — Stage and recover under local ownership

D `src/{relogin,state,connections,logout-ownership,operations}.ts`,
`src/consent/consent-store.ts`, `test/{state,cli-connections}.test.ts`.

- [ ] Add `keeps both generations when resolve cannot prove a current winner`.
  For either outcome with `current=false`, missing ownership or unknown after
  erasure, assert unchanged marker, index and pairs, zero admissions, pointer
  switches and commit retries. Warn that the old login may have ended.
- [ ] Fail each write, rename, unlink and sync. Reopen from another process
  before repair. After marker unlink inject parent sync failure twice and
  assert `expect(admissions).toBe(0)` even with no marker visible. Exercise
  resurrected marker, missing candidate, corrupt index and both logout races.
  Crash after reservation, midway through staging and around send intent.
  Require zero finish calls for proven unsent recovery. After publication
  verify all readers select the successor even with old files present.
- [ ] Run `pnpm exec vitest run packages/device/test/state.test.ts packages/device/test/cli-connections.test.ts`.
- [ ] Reuse `withLogoutOwner`, runtime exclusion, `readConfirmation` and
  `inspectLogout`. Refuse live or uncertain runs without stopping them.
  Check pending reductions and credential dependencies before target mutation
  and immediately before commit. Persist the local reservation before staging
  in a durable preparing phase. Preserve original material and receipts.
  Stage one private generation with fresh consent, both ceilings initially off.
  Sync and verify both files and directories before recording the synced marker
  binding attempt, roots, deployment, org, device, A and both generation digests.
  Durably advance the index to send intent before any commit can leave.
- [ ] Recover preparation via login under the original lock. Only a verified
  preparing record with intact original, consistent inventory and proof that
  sending was impossible permits removing this attempt's partial staging and
  durably retiring its reservation without a candidate or network request.
  Preserve the original pair. A marker or possible send requires resolve.
  Missing candidate after possible send, contradictory evidence or uncertain
  phase blocks recovery. Absence or timeout never proves non-delivery.
- [ ] Use one authoritative generation selector in state and connections for
  all readers and writers, including consent, start, service and logout. Pin
  the selected generation and exact credential file identity under ownership.
  Local logout tasks 1 and 5 revalidate both before give-up and conditional
  unlink. Reject a changed selector or file even with identical bytes.
  Resume only that recorded removal after interruption. A removed or
  damaged current generation never selects a retained predecessor.
- [ ] Implement `recoverLogin(owner: LogoutOwner, decision: Decision): Promise<void>`.
  Use this same publication path for a known commit response and recovery.
  Require exact identity and current status. For committed switch the pair with
  one atomic pointer and verify after parent sync. For cancelled verify the
  unchanged original. Never reinitialize on retry. On unverifiable responses
  stop before publication or unlink and require exact reconciliation.
- [ ] Before unlink persist a discoverable finalization record in the shared
  index with selected generation and attempt. Keep candidate and original.
  Unlink marker and sync parent. On failure return nonzero and retain the
  record. On re-entry through login resolve again, verify the pair and repeat
  directory sync even if already absent. Only then durably finalize the index
  and allow cleanup. Every entrant verifies index durability and generation
  before admission, including after failed index sync. Never trust absence alone.
- [ ] Rerun both suites. Commit as `feat(device): recover staged login generations`.

### Task 5 — Integrate login and verify both gates

D `src/{api,commands/login}.ts`, `test/{login,start,service,cli-connections}.test.ts`,
K `test/dial-in/relogin.dual.test.ts` and `docs/deploy/device-grants-cutover.md`.

- [ ] Add `never resends after a lost reply and permanent erasure` to the
  CLI and dual suites. Drop the reply after commit, purge via each real worker
  separately and restart twice on the other replica. Expect two resolve calls,
  unknown both times, one total commit, no new code, creation or successor,
  Task 4 evidence intact and start, service and logout blocked. Probe delayed
  commit separately and require the same unverifiable error with no writes.
- [ ] Test interruption before and after commit, repeated resolve, supersession,
  old server, busy sibling, lost first token, missing originals, moves, reuse
  after logout, pending reductions, known or uncertain /8 dependency
  and /9 without ledger. Assert `expect(commitCalls).toBe(0)` on every veto.
  Race real login in both orders against logout, managed restart and service mutation.
- [ ] Run `pnpm exec vitest run packages/device/test/{login,start,service,cli-connections}.test.ts`.
- [ ] Reuse `login --url`. Before requesting a code offer scoped recovery of
  indexed attempts for that deployment. Select explicitly when ambiguous.
  Apply Task 4's unsent branch first. For possible sends use only resolve with
  the staged secret. Never resend commit on uncertain delivery. Keep unrelated
  connections selectable.
- [ ] For new attempts use Task 2 without fallback. Create only into a verified
  unused destination, warn on uncertain delivery and follow Task 3. For replacement
  require original account, root, deployment, org, device and credential.
  Remove sibling sweeps. Send commit only under continuous ownership after Task 4
  preparation. Block on an uncertain outcome until resolve succeeds.
  Check predecessor and returned successor identities before publication.
  Reauthenticate before dispatch.
- [ ] For /9 require the supervised cutover handoff through D and E, stopped
  original and restart exclusion. Compare operator-supplied device ID, A and
  checksum to local device ID, proposal A and recomputed journal checksum.
  The credential lacks machine ID. Verify continuity in the kernel. Preserve
  workspace, journal and prior keys. Check fresh enrollment, old credential
  refusal and no inherited authority. Keep /8 recovery separate and #2042
  debt with its original transaction. No local report settles it.
- [ ] Extend Task 1's dual suite here for local task 6 to reuse. Drive the built
  device CLI in an isolated home against real kernel replicas over HTTPS.
  Gate delivery at the transport boundary. Keep real decision transactions,
  local writes, restart recovery and logout. Compare durable decisions, active
  machines, audits and local files across restart. Preserve evidence and debt.

  | Fault | Required result |
  | --- | --- |
  | Crash before staging completes | Under the original lock undo only proven unsent preparation. Otherwise block. Logout cannot clear it. |
  | Drop commit reply after A becomes B | Restart login via the same deployment on the other replica. Interrupt publication and final sync separately. Exclude logout until resolve and durable B publication. No reissue. |
  | Delay commit, resolve first, release commit | Cancellation persists. A remains current. No early logout, B publication or late commit effects. |
  | Lose first token after issuance | Match the issued ID from confirmation to the exact org, device and machine in Devices. Block on uncertainty. No automatic cleanup or sibling effects. Sign out only a verified unused match. Verify a fresh ID on retry. |
  | Log out after recovered publication | After independent B stop proof, interrupt after outcome, delete intent, unlink and parent sync. Require one B request, at most one effective B removal and no fallback to A. |

- [ ] On Linux and macOS separately build the matching CLI with
  `pnpm exec tsc -b packages/device`, run
  `pnpm exec vitest run packages/kernel/test/dial-in/relogin.dual.test.ts`
  and `pnpm exec vitest run packages/device/test`. Share both platform results
  with local task 6. Rerun the other focused suites and `pnpm verify --fast`.
  Drain old issuing replicas, outstanding approvals and incompatible local
  writers before enabling replacement.
  Keep release blocked on #2078. Under D1 defer the `@capybara-hq/device`
  minor changeset until the coordinated release after core SDK and provider
  publication and the T11 rehearsal. Commit as
  `feat(device): finish verified replacement through login`.
