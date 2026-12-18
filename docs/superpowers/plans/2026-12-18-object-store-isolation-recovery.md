# Object store isolation recovery plan

Follow the [recovery design](../specs/2026-12-18-object-store-isolation-recovery-design.md)
for [phase P5.2](2026-12-04-extension-permission-model.md#phase-5-device-streams-storage-conversation-targets).
Build the kernel half and its evidence. Change no pin, release, deployment file or operator
permission, and touch no real provider or backend. Keep #2126's required-store harness and
#2132's loader characterization intact.

Work in order. Write each failing control first and verify that the intended assertion fails.
Tasks marked **separate review** (migrations, trust boundaries, multi-replica behavior) are
reviewed alone on the most capable model before the next task builds on them. Write the
findings, naming the covered commit, to `~/capybara-ops/reviews/`. Fix every finding before
moving on; none is accepted as risk. Per `AGENTS.md`, each new unit or container test joins its
checked-in list (`packages/kernel/test/unit-tests.json`, `container-tests.json`, and the testing
package's own list) in the same change. Tests use no fixed sleeps and no per-test timeouts.

## 1. Extend the characterization harness

**Test infrastructure only.** In the catalog CLI test file from #2132 and a new PG integration
file, add observation of module evaluation and setup (an instrumented synthetic provider that
records every import, setup and effect), so refusal can be shown to evaluate nothing. Keep
substitution test-only.

- [ ] Reproduce today's decisions: matching pin, moved pin with fallback, missing grant, changed
  integrity. Add a second eligible provider on the same namespace.
- [ ] Accept when each case reports module evaluations, setup calls and the selected identity,
  and the existing 42 tests still pass.

## 2. Enrollment, selection and attempt tables

**Migration, separate review.** Add one expand-only migration (`0287_…` at `e098e281e`, `IF NOT
EXISTS`): a permanent enrollment table, the selector with fence and decision version, the
append-only attempt history, the canary intent and debt table, and challenge rows. No `org_id`
(deployment-wide); no drops. Add service code that reads and writes them under an `XactLock`
advisory lock, with no credential or signed URL column.

- [ ] A migration test applies on an empty and on a populated database twice. Update/delete of
  enrollment and history rows is rejected at the database. Recreating the same extension name
  cannot reset the selector.
- [ ] Accept when `pnpm check:migrations`, `pnpm check:applied-migrations` and the org-filter
  check pass, the migration
  is idempotent, and a rolled-back transaction leaves no partial record.

## 3. Serialize every slot writer

**Trust boundary and multi-replica, separate review.** Route first enrollment, promotion,
ordinary install, the persist branch (`extensions/admin-ops.ts` 949–980, version-exists and
manual persist included), and grant, config and destination changes for the slot through the one
lock and comparison at the common transaction boundary. Unrelated providers keep the generic
direct contract.

- [ ] Race enrollment against ordinary installation, and two promotions, on two replicas: one
  winner, the loser refuses with a distinct reason. A held candidate is never reported active.
- [ ] Remove each enrollment record in turn: the deployment closes, never looks unenrolled.
- [ ] Accept when no writer reaches the slot except through the guard (a grep-style control
  fails if a new direct writer appears) and the unrelated-provider path is unchanged.

## 4. Prepare, promote and abort

**Migration-adjacent transaction and multi-replica, separate review.** Build the transitions of
design section 4: freeze and prepare (previous selector, unique attempt, deadline on PG `now()`),
stage verified bytes before the writer transaction, one atomic promotion transaction with a final
generation reread, abort under lock, and teardown of captured consumers. Add the kernel's typed
supervisor port; the only implementation is the testing-package double (no config field, CLI or
HTTP write route).

- [ ] Abort after a commit is refused. Abort over a changed predecessor is refused. Abort with
  invalid old authority is refused.
- [ ] Inject a failure between staging and commit: no selection exists afterwards. Stage happens
  before the transaction opens (asserted by ordering).
- [ ] The persisted final generation equals a fresh reread. An ambiguous return is resolved only
  by an authoritative reread, never by replaying. A committed transition is never compensated.
- [ ] After the commit no captured consumer reads through the old provider. A later aborted
  attempt leaves the earlier committed selection intact.
- [ ] A comparison race with a grant, config or destination change on a second replica refuses
  one side. Deadline expiry is judged on PG `now()` with the replica clock skewed.
- [ ] Accept when enrollment is reachable only through the double and no route or config field
  was added (`pnpm check:platform-ops` unchanged).

## 5. Offline eligibility

**Trust boundary, separate review.** Add an inspector that reads declarative metadata without
importing code and refuses before drain: new migrations, new dependencies, another extension
required, an unreviewed build, setup beyond registration.

- [ ] Test an ineligible package for each reason, and an instrumented provider that attempts
  an effect before readiness: the trial fails on any observed effect.
- [ ] Accept when every ineligible case is refused with its reason, zero module evaluations, and
  the instrumented effect counters are all zero.

## 6. Bind the host, CLI and recovery reader to one owner

**Trust boundary, separate review.** Once enrolled, restrict `loadCliObjectStore`
(`catalog/cli.ts` 174–246), the host's declared and installed passes and the recovery reader
to the selected identity, decided before any candidate evaluation. Fail closed on shadowing
or refusal; no fallback to a second provider. Preserve generic election outside enrollment.

- [ ] A differently named declaration, a second approved install on the same namespace, a
  missing selector and removal of either enrollment record all leave the deployment closed with
  zero evaluation of alternates (instrumented from task 1).
- [ ] One refusal test each for a duplicate slot, a missing pin, a missing module and an unmet
  migration prerequisite, each with zero alternate evaluation.
- [ ] Accept when all three loaders produce the same owner or the same refusal, and a store
  opened at the same endpoint by another provider is not accepted.

## 7. Lifecycle decision and closed startup

**Multi-replica, separate review.** Add the early `ordinary` / `maintenance` / `closed-diagnose`
decision in `KernelLifecycle.start` before `prepareKernelDatabase` (272), after the connectivity
checks, so the writes at 272, 275 and 278 stay behind it. Close both marketplace syncs, both
bootstrap passes, both extension passes, CLI catalog loading, `mountPlugins`,
`extensionLifecycle.start`, `revocations.start`, listeners, bus delivery, schedules including
`runOnStart`, queue claims and gateway leadership while closed. Maintenance verifies migration
state and runs no core or extension migration. Enrolled ordinary restarts run the provider-first barrier.

- [ ] An ordering trace test over every work surface, in both modes, with an injected failure
  of init: the roster stays closed and diagnosable, no other owner is selected.
- [ ] Held and failed bootstrap, ordinary restart before and after abort, catalog unavailable.
  A pending required grant blocks a fresh start: exercise both bootstrap passes and assert the
  precise reason. Drain includes command (CLI) processes.
- [ ] Accept when zero work surface fires before release in maintenance, and the two existing
  start-order tests (`storage-readiness.test.ts`, `isolated-storage-startup.dual.test.ts`) pass.

## 8. Challenges and release (dual admission)

**Multi-replica and trust boundary, separate review.** Provider-first challenges with fresh
incarnation and effective decision; reciprocal reads including a fresh CLI process with the
matching pin; the completed single-use CLI receipt; the conditional release transaction
(fence, authority, distinct live challenges, inventory, no debt); the dual admission recheck
before work. A testing-package supervisor double owns closure, inventory and permission.

- [ ] Duplicate and stale receipts, a lost role, config change, same-generation revocation,
  supervision loss and expiry each invalidate the round. An expired deadline never admits.
- [ ] A stale supervisor resuming after a new fence is refused at each work admission (its own
  test, separate from the matrix rows).
- [ ] Every row of the crash matrix as a test: closed before prepare, lost commit reply, release
  without confirmation, a starter paused after its permission read (the stale writer cannot act
  before the new round proves exit), controller death during restoration.
- [ ] Accept when no row of the matrix can open the roster without the latest fence and
  supervisor permission, and a new round never reuses an acknowledgement.

## 9. Canary debt and historical reads

**Separate review (backend consistency).** Persist the intent before any probe write; settle
finality; separate cleanup authority at the original destination; uncached historical reads with
reference and digest recheck. Canary write, finality and cleanup are inline intent-first calls
of the challenge path (queues are closed); outbox rows written during closure drain only after
release; no BullMQ job is added. If the reference table carries `org_id`, the recheck runs
inside `asPlatform(reason)` with the deployment-wide marker.

- [ ] Late success at A after apparent absence, new config at B with the same key, revoked
  cleanup authority, reopening with old debt (refused), concurrent deletion of the last
  reference (invalidates the probe) versus missing bytes under a live reference (fails).
- [ ] Accept when no case erases debt without the original destination's finality and cleanup
  proof and diagnosis stays available through PG.

## 10. PG recovery surface and restore reconciliation

**Separate review.** The PG-only surface reports phase and outstanding work without a catalog,
module resolution, provider load or storage settings. Reconcile a restored PG with the
independent inventory before start. A changed snapshot advances the fence and opens a fresh
closed round.

- [ ] Restore with a behind fence, a missing enrollment, and missing debt rows: each stays
  closed and reports. Changed approvals under the same owner advance the fence and invalidate
  challenges.
- [ ] Accept when the surface works with the provider and storage settings deliberately broken.

## 11. Mixed-version fleet

**Multi-replica, separate review.** Selector record version, build identity in challenges and
receipts, refusal of a newer record, release counting only inventoried builds.

- [ ] A legacy-build replica that ignores enrollment never writes a challenge: the refusal comes
  from the supervisor double's attestation (live process set differs from the inventory), and
  the test asserts PG alone would not have blocked it. A different CLI build is refused;
  enrollment is refused until every inventoried build reads it.
- [ ] Accept when no mixed roster can be released and no rollback path exists.

## 12. Final evidence and gates

**Evidence only.** Add the dual-replica maintenance run and the node-failure run to the testing
package's `packages/testing/test/container-tests.json` (or the kernel's
`packages/kernel/test/container-tests.json` for a kernel-side file; name the file per test):
two replicas on the maintenance path; then one node fails before the
last challenge, after it, and after release before role start, with the other surviving.

- [ ] Observe every work surface, canary debts, cleanup and actual process exit. Recover with a
  new round. Cover a total restart and an unavailable supervisor.
- [ ] Add a changeset when a published package changes. Update `tools/ci/README.md` and
  `tools/ci/src/affected.ts` if the plan's CI selection changes, and `tools/checks/README.md`
  for any new check (with a red fixture).
- [ ] Run the focused tests, then the root gate. Attach results and review findings per task.

```sh
pnpm exec vitest run <the new and changed files> --maxWorkers=2
pnpm check:agent-docs
pnpm verify --fast
git diff --check
```

- [ ] Accept when the two-replica run, the node-failure run with a surviving peer and every
  matrix test pass with zero skips, no real provider or backend was touched, and `bootstrap.json`
  is unchanged. Leave the official signed archive, provider-side backend operations, real
  supervisor enforcement, deployment support, the pin switch and 5.3a to separate proposals.
