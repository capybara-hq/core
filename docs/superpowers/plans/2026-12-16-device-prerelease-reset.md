# Pre-release device reset implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Rehearse one single-host upgrade without carrying old permissions into /10.

**Architecture:** Use the existing /9 owner APIs while cleanup is reachable. After
shutdown, compare PostgreSQL and queue inventories across one standalone migration.
Keep the old device journal and reconnect to the same logical device.

**Tech Stack:** Capybara rc.218, official target images, PostgreSQL, BullMQ and the
deployment's queue engine, plus matching provider and device artifacts.

**Spec:** [Pre-release reset](../specs/2026-12-16-device-prerelease-reset-design.md)

## Global Constraints

- Planning only. Review this plan before execution. Limit any authorized trial to an
  isolated disposable environment with synthetic data. No production commands here.
- Follow the [runbook](../../deploy/device-grants-cutover.md) except for the reset and
  observation decisions in the spec. Never repurpose the original zero-directory
  case or its two-directory negative control. A reset is a separate fixture.
- Keep business data, original proof, unrelated jobs and audit history. No direct
  database edits, queue flushes, forced retirement, ordinary worker cleanup after
  isolation, or new compatibility code. Halt at the first missing or failed check.
- Record UTC, operator, build identities, scoped counts and restricted evidence
  references in a separate trial ledger. Never record credentials or job payloads.
  Before/after checks can miss transient writes. Do not claim continuous observation.

## Review Focus

- A stale enrollment can return 204 while leaving permissions unchanged.
- A host row can disappear while a detached placement remains owed.
- An old process or scheduler can restart between inventories.
- Equal counts can hide changed jobs, devices or missing organizations.
- A successful migrator can skip an expected plugin.

### Task 1: Prepare the rehearsal and its controls

**Files:** Update `docs/deploy/device-grants-cutover.md` and the matching section in
`docs/deploy/release.md` in a reviewed docs PR after plan approval. Keep historical
procedures distinct. No application change is required by this plan.

- [ ] Document the single-host exception alongside the retained-enrollment route.
  Trace every departure from the existing checklist to the approved spec. Replace
  continuous event capture and offset anchors only for this route. Mark inapplicable
  cleanup-controller and stream tests with the reason. Do not mark them passed.
- [ ] Check links, run `git diff --check` and `pnpm check:agent-docs`, then run
  `pnpm verify --fast` before submitting the documentation change.
- [ ] In the isolated test checkout run both T11 container suites separately from
  fast verification. Require both suites to pass and verify a `killed` response
  alone leaves the stop obligation outstanding.

  ```sh
  pnpm exec vitest run packages/kernel/test/devices/grant-debt.container.test.ts packages/kernel/test/devices/stop-evidence.container.test.ts
  ```

- [ ] Record source rc.218, schema through 0279, exact target digest, architecture,
  installed plugin versions and expected core, backfill and plugin journals.
  Check [migration inputs](../../deploy/device-grants-cutover.md#offline-migration-prerequisites-for-both-paths)
  before the outage. Use rc.220 only as the pin baseline. Stop if the candidate
  lacks subsequent fixes or the matching /10 test artifact has no approved source.
- [ ] Use disposable storage and device homes. Follow the
  [lab workload](../../deploy/device-grants-cutover.md#rehearsal-inputs).
  Run Z, TWO and reset independently. Start TWO and reset more than 24 real
  hours before A. Verify one elapsed and one future unrevoked directory on
  separate roots in each. Z has none. Add remembered private
  hosts to reset. Include an empty org, an unaffected org and unrelated jobs.
  Record files and journal checksums for continuity. TWO must stop at C without
  migration. Never revoke its enrollment to convert it to a passing result.

### Task 2: Prove the /9 drain and reset

**Evidence:** One inventory per checkpoint, using the
[runbook queries](../../deploy/device-grants-cutover.md#inventory-before-and-after-each-barrier)
and the original org and device IDs. Preserve identities even after revocation.

- [ ] Before A require separate live one-hour chat and 24-hour task commands.
  Run the paused task once without trial. Preserve its run, original tag and
  binding dependencies on the task grant and outside consent. A synthetic model
  supplies only model output. Require independent review of the already-installed
  local-agents case, a real owner-launched tree and the original host identity.
  Never preinstall the plugin. Stop on any missing control.
- [ ] Take A before closing ingress. Freeze starts, approvals, automation, login
  replacement and automatic grants. Leave cleanup reachable. Disconnect and revoke
  the task grant alone first. Verify its original tag is owed. Separately archive
  the owner tree conversation and verify the tree stop is owed. Reset chat auto,
  withdraw remaining grants and require pending stops until exact proof.
- [ ] Reconnect. Verify original command tags and service trees, then withdraw host
  consent and independently match service, machine and placement, host removal and
  zero detached debt. Verify no pending ceiling reductions. Revoke private hosts while
  online and require all acknowledgements. A wrong receipt or an unresolved debt
  in a disposable control must block client shutdown and registration removal.
- [ ] Save the remaining directory IDs and devices per org. Require the matching
  live personal enrollment for each reset. After private-host acknowledgements,
  recheck all original machines for zero pending reductions, active work, unresolved
  stops, legacy fences, detached placements and enrollment debt.
  Only then stop the old client, disable restart
  and preserve its state. Record the settled journal checksum for re-login.
  In reset only, use the owner session to POST
  `/api/v1/orgs/:orgId/devices/:id/machines/:machineId/revoke` once per target.
  Verify the expected revocation and logged-out state by reading back the records.
  Test a missing enrollment and stale success separately. Neither permits migration.
- [ ] Compare the unaffected org before draining it separately. Take B across all
  orgs. Require zero unrevoked grants and directories (past, future and untimed), active
  work, reductions, private-host obligations, host rows and stop debts in each org.
  Require zero directory dependencies and pending network invalidations on the
  frozen targets. Preserve clean registrations. In TWO alone the original two
  directories remain at B and C and must block migration.

### Task 3: Verify a closed outage and recovery point

**Evidence:** C inventory and a separate isolated restore report.

- [ ] Drain the outbox. Disable restarts. Stop old API and gateway, then workers. Reconcile both releases' full queue lists, schedules and platform
  outbox. Page by state, org, kind and ID until stable. Remove only individually
  verified obsolete pending timers as specified in the runbook.
- [ ] Verify process counts, disabled restart policies, connection lists and writer
  isolation. Record zero old sessions and no new admission or queue writers.
  Take C with all orgs present. Repeat these checks at D and E. In separate controls
  supply an unexpected writer, a missing org and an equal-count job substitution.
  Each must stop progress. Never inject work during the measured interval.
- [ ] Back up both stores together under isolation. Restore into a separate,
  non-serving copy before any /10 write. Match C by identity including revocations,
  queues, schedules, journals and receipts. Account for timer aging. A missing
  backup component or unexplained difference blocks migration.

### Task 4: Verify the target without opening general admission

**Evidence:** D and E comparisons, controlled login and independent review.

- [ ] Run only the official target's standalone `capybara migrate` per the
  [migration instructions](../../deploy/device-grants-cutover.md#standalone-migration-and-final-checks).
  At D check the expected manifest and every scoped inventory against C.
  Reject a test manifest missing one expected plugin even on exit zero.
- [ ] Take E as a fresh read before bootstrap. Require the same data and zero
  residual authority and obligations. Keep the outage closed on any discrepancy.
  A /9 restart invalidates C onward. For a possible partial /10 write preserve
  the fence and follow [reviewed recovery](../../deploy/device-grants-cutover.md#partial-write-recovery).
  Never restore withdrawn authority. No directory cleanup command runs here.
- [ ] Only after both checks pass, bootstrap the matching provider. Re-review
  installed local-agents and verify modeDigest. In the isolated trial test /9
  protocol refusal independently of old credential rejection. Re-login to the
  original device and verify journal continuity and no inherited authority.
  On first reconnect require revocations, reductions and outstanding stops to
  reconcile before any dispatch. Only then obtain fresh consent, explicitly
  reselect auto and run one controlled command once.
- [ ] Separately exercise a later disconnect and reconnect as in the [switch checks](../../deploy/device-grants-cutover.md#switch-and-reopen).
- [ ] Submit the redacted checkpoint results and negative controls for independent
  review. Record any untested condition. Trial approval neither deploys production
  nor publishes the device. The core precedes the device, which ships last.
