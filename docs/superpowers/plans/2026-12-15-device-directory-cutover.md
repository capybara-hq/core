# Device directory cutover implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development
> (recommended) or superpowers:executing-plans to implement this plan task-by-task.
> Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Withdraw only previously inventoried dated directories during a fenced /9 to /10 transition.

**Architecture:** An operator-only CLI opens a Redis-free kernel context. A scoped kernel
service verifies every org, withdraws bounded pages transactionally and checks postconditions.
The release operator proves isolation independently.

**Tech Stack:** TypeScript, NestJS, Kysely, PostgreSQL, Vitest, pnpm.

**Spec:** [One-shot directory withdrawal](../specs/2026-12-15-device-directory-cutover-design.md)

## Global constraints

The original feasibility request carried no approval. At 17:48 CST on 2026-12-15 the
device coordinator relayed the maintainer's direct approval for the official one-shot
nonzero path after /9 work and host shutdown and full admission isolation. Require zero
in every org before reopening. Obtain independent review of these revisions, report
design and plan Ready to the coordinator and await assignment before C1. No credential
source, execution, cut, READY or production authorization follows from this ruling.
Use a separate worktree from current main. No ordinary worker, image injection, direct data
edits, retirement, machine revocation or release. No API, schema or wire change. Only a
reviewed official pin image can run the live rehearsal. A successful command cannot reopen traffic.

## Review focus

1. Empty org omitted by grouping or a NULL expiry mistaken for no directory — C1.
2. Dependency, new grant or host debt appearing after inventory — C2.
3. A stale device lock or partial page interpreted as completion — C2.
4. Network invalidation or epoch publication escaping a failed page — C2.
5. Internal producers starting in an apparently idle deployment — C3 and C4.

## Wave table

K = packages/kernel, A = apps/capybara. The first three tasks ship together. Review
each high-risk change independently before moving to the next wave.

| Task | Depends on | Files | Risk | Wave | Review |
| --- | --- | --- | --- | --- | --- |
| C1 Census | Reviewed design and plan plus coordinator assignment | K cutover guard, container suite and list | High | 1 | RLS and drain |
| C2 Withdrawal | C1 | K withdrawal, CLI context and container suite | High | 2 | Locking, authority and outbox |
| C3 Operator entry | C2 | K export, A command, tests, changeset | High | 3 | CLI isolation |
| C4 Evidence | Official pin for Z, C3 in official pin for nonzero maintenance | Deployment runbook and restricted ledger | High | 4 | Independent operator review |

### Task C1 — Account for every org

**Files:** Create `packages/kernel/src/devices/directory-cutover-guard.ts` and
`packages/kernel/test/devices/directory-cutover.container.test.ts`. Update
`packages/kernel/test/container-tests.json`.

- [ ] Write tests for independent Z, TWO and NULL cases, revoked history, two orgs sharing
  local identifiers, an empty org and an inaccessible org. Expect explicit counts
  `[past,future,untimed]` of [0,0,0], [1,1,0] and [0,0,1]. Fail on a missing org.
- [ ] Run `pnpm exec vitest run packages/kernel/test/devices/directory-cutover.container.test.ts`.
  Confirm the missing guard is the reason for failure.
- [ ] Implement read-only enumeration using asPlatform with the org-filter marker for
  the roster only. Call withOrgScope before each org transaction. Capture exact target
  identities and original dates privately. Preflight all orgs before the first write.
- [ ] Test every spec blocker independently. Include a stopped binding with a retained
  directory dependency, a missing host row with detached placement debt, a pending
  network with empty scopes, and new stop evidence already settled by the next scan.
- [ ] Compare the [restricted ledger](../../deploy/device-grants-cutover.md#restricted-checkpoint-ledger)
  against an independent roster. Test positive RLS visibility, hidden foreign rows,
  inaccessible and empty scopes, /9 versus 0281 withdrawals, pending reductions,
  receipt and outbox identity swaps, registration, audit and epoch drift. Prove an
  unrelated browser network neither blocks nor changes. Keep target checks through E.
- [ ] Re-run the suite and `pnpm check:org-filter`. Commit
  `feat(kernel): verify directory cutover preconditions`.

### Task C2 — Withdraw bounded pages without additional obligations

**Files:** Create `packages/kernel/src/devices/directory-cutover.ts` and
`packages/kernel/src/infra/cli/directory-cutover.ts`. Modify
`packages/kernel/src/devices/withdraw-authority.ts` and the C1 suite. Keep ordinary
GrantRepair and grant job semantics unchanged.

- [ ] Write failing tests with 36 dated directories, no grants and an unchanged enrollment.
  Force contention from a second database connection and inject a late grant and dependency.
  Require nonzero failure without silently skipping a locked device or withdrawing a grant.
- [ ] Test equal-count target substitution before startup, roster drift, altered dates,
  enrollment change, signature mismatch and drift under lock. Verify the restricted
  signed D manifest against C, deployment, digest, reservation generation and all
  target tuples before mutation and under every page lock. Reject any discrepancy.
- [ ] Run the C1 suite. Confirm failures precede implementation.
- [ ] Open openKernelCli with redis false and a minimal module importing
  PermissionCeilingWritesModule. Close on every exit. Inside the org scope use
  @Transactional per page. Lock the device and ceiling in order. Recheck the guard
  under lock. Reuse the locked directory path of withdrawDatedPage with a rejecting
  owed-work adapter. Reject unexpected transactional outbox writes before commit.
- [ ] Verify exactly the page IDs, one audit per directory and one device epoch advance
  per nonempty page. Check missing epoch initialization, stale CAS rollback, no profile
  reset and no new network, stop, enrollment or queue obligation. Prove audit and
  publication errors roll back all page effects.
- [ ] Interrupt after page one. Verify no success result, 32 revoked, four remaining.
  Lose the commit response. Block retry until exact revocations, audits and epoch
  deltas prove the first page against the original signed manifest. Reject a replaced
  census or ambiguous commit. On authorized retry require four new withdrawals and a
  fresh all-org zero read. A further run must add no audit or epoch change.
- [ ] Run the C1 suite plus `pnpm exec vitest run packages/kernel/test/devices/grant-revocation.container.test.ts packages/kernel/test/infra/kernel-cli.test.ts`.
  Commit `feat(kernel): withdraw drained directory grants in isolated transactions`.

### Task C3 — Expose a single official entry

**Files:** Modify `packages/kernel/src/index.ts`, `apps/capybara/src/args.ts`,
`apps/capybara/src/cli.ts` and `apps/capybara/test/args.test.ts`. Create
`apps/capybara/src/commands/withdraw-dated-directories.ts`,
`apps/capybara/test/withdraw-dated-directories.test.ts` and
`.changeset/device-directory-cutover.md`.

- [ ] Test the exact proposed command, invalid options, nonzero failure propagation,
  count-only output and redaction. Confirm red with `pnpm exec vitest run apps/capybara/test/args.test.ts apps/capybara/test/withdraw-dated-directories.test.ts`.
- [ ] Require a fixed read-only verified manifest and the deployment controller's
  exclusive generation from preflight through final read. Deny arbitrary target flags,
  competing invocations and timeout takeover. Test bounded lock waits and lost
  exclusivity between pages and during commit. Require session termination, no
  further writes and reconciliation before any authorized retry. Test that replacing a
  generation requires independent authorization bound to the same original inventory.
- [ ] Combine C2 inventory checks with replacement-generation tests. Reject the original
  signature alone, unsigned linkage and any observer gap. Require independent linkage
  to the unchanged signed inventory after verified termination of the old writer.
- [ ] Test normal file config resolution and environment precedence under the
  [maintenance configuration gate](../../deploy/device-grants-cutover.md#maintenance-configuration-gate).
  Fail before mutation on absent or invalid masterKey, previous keys, empty or live
  redis.url, inherited mounts, conflicting overrides or wrong DB mode. Require clean
  allowlisted inputs and runtime DB privileges. Test that no sealed read, encryption
  or encrypted write occurs from startup through shutdown, including failure paths.
- [ ] Export only the command facade. Register the one-shot dispatch without start,
  bootstrap, migration, device or force options. Use the runtime DB login.
- [ ] Test the actual module graph with unreachable Redis. Verify absence of bus, schedulers,
  HTTP listener, gateway, worker, relay, extension execution and all queue tokens from KERNEL_QUEUES.
  Inject an attempted outbox add and require rollback, even for a duplicate ID.
- [ ] Add kernel and CLI patch changesets in the named file. Run the CLI tests,
  `pnpm check:kernel-conventions`, `pnpm check:org-filter` and `pnpm verify --fast`.
  Commit `feat(cli): add one-shot device directory withdrawal`. Request independent review.

### Task C4 — Rehearse only after the official pin is available

**Files:** Update `docs/deploy/device-grants-cutover.md`. Record restricted evidence in
the T11 ledger, excluding credentials, raw commands, user paths and connection strings.

- [ ] Check the [offline migration prerequisites](../../deploy/device-grants-cutover.md#offline-migration-prerequisites-for-both-paths).
  Before C reject missing split provisioner, runtime, owner, keyring, required login,
  local archive or writable staging. Verify no conversion or secret inheritance into
  cleanup. In separate disposable controls induce a previously unexpected pending
  permission or login skip after preflight. Fail D even on exit zero. Match every
  revision, digest, schema, journal, backfill and reviewed skip reason exactly.
  Check that no bootstrap, approval or login reconciliation runs through E.
- [ ] Before the formal nonzero rehearsal require separately authorized disposable
  controls with the signed-off official digest and actual command. Establish no
  ciphertext dependency before approving any dedicated key. Record approved sources
  and purposes without values, effective file and environment checks, mount and
  identity separation, denied Redis and external egress, startup, DB effects and
  clean exit. Missing key and inherited config must fail before mutation. Neither
  module tests nor a successful boot alone suffice. Stop if approvals or proof are missing.
- [ ] For Z, TWO and an independent nonzero fixture record A and B. Before C disable
  restarts, fence every old
  replica and producer, verify zero old DB sessions and prevent reconnection. Monitor
  every internal and extension queue continuously from before C through E. Fail on gaps.
- [ ] Reconcile [queue coverage](../../deploy/device-grants-cutover.md#verify-queue-coverage)
  for both releases, every extension, empty prefix, shard, platform job and schedule.
  Prove both stores reject existing and reconnecting writers. In disposable controls
  require a read-only observer to detect transient enqueue/removal, new queues, restart
  and observer interruption via metadata offsets and heartbeats. Halt on any gap.
- [ ] Verify the coordinated post-drain C restore point outside the fenced deployment including
  journals, queue offsets, registration and receipts. Test pre-write abort, interruption
  after committed migration, after committed page and after bootstrap. Require
  [authorized recovery](../../deploy/device-grants-cutover.md#partial-write-recovery)
  with external effects and stale jobs reconciled. Never restore withdrawn authority.
- [ ] Verify C is invalid after any /9 recovery. Require a new B, isolation proof and
  C before any /10 write. Treat a failed migration as a possible partial write.
- [ ] Run Z independently. From C to D allow only standalone `capybara migrate` from
  the pre-staged official digest. Reject default Compose init, dependency or image pulls,
  service startups and cleanup. Capture only sanitized executable and argument names,
  process tree, mounts, credential separation and network policy. Verify D and E separately
  return all zeros before allowing bootstrap.
- [ ] Preserve TWO at C as the negative control. On the independent maintenance fixture
  verify the same past and future rows, C isolation and recovery point. Run standalone
  migration only. After D verify the signed scope and run the official one-shot entry
  under exclusive control. Match IDs, audits, epoch deltas, host receipts, unchanged
  registration, zero new obligations and all-org zero including NULL at E.
- [ ] On both paths keep E provisional under the fence until closing scans reconcile
  with observer offsets. Require D and final E before any separate bootstrap handoff.
- [ ] Verify /9 refusal, then login to the same logical device with /10. Record actual IDs,
  retained journal, fresh consent and no inherited authority. Submit the evidence for
  independent review. No production action or device changeset follows automatically.
