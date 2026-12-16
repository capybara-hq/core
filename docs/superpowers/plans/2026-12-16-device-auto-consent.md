# Device Auto Consent Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let an owner confirm outside-sandbox access with auto mode without activating another target's dormant delegation.

**Architecture:** Serialize every outside-sandbox switch enablement against grant writes in PostgreSQL. Check the complete delegation set before enabling, then commit the reviewed switch and exact target decision together. The web sends one session-bound confirmation.

**Tech Stack:** TypeScript, NestJS, Zod, Kysely, PostgreSQL, Next.js, React Query, Vitest.

**Spec:** [F12 for #1556](../specs/2026-12-16-device-auto-consent-design.md), approved at `2628225d8` against `849bc303a`. Read both documents before execution.

## Global Constraints

- Live owner session, current membership and `approvals.decide`, personal device, same owner and org, exact enrollment and target. No token, admin override or unattended consent.
- Keep D1 profile and task boundaries, command review, local ceilings, admission and send checks. The switch alone approves no command.
- No new route, migration, protocol, duration, host permission or automatic retry. Keep all reductions available while off.
- Use org-scoped transactions, durable outbox work and existing authority publication. No process-local coordination.
- Read AGENTS.md and the writing-kernel-api, writing-device-providers and writing-web-ui skills before touching their areas. Use English code and en/zh UI. Run commands at the worktree root.
- Reuse existing test files and projects, one app per integration file, deterministic barriers and no sleeps or per-test timeouts.

## Review Focus

- An idle or future task outside the visible page must block even a one-command enablement (T1).
- A revoked consent is followed by another enable and disable. The original off revision must fail (T3).
- A new root has no row yet. Reserving it must preserve both exclusive claims and reject cross-org roots (T2).
- A first send loses its response before a withdrawal. Replaying it must leave consent off (T4).
- A query refresh changes only consent while the dialog is open. Confirmation must require review again (T5).

---

## File map and merge boundaries

Paths below use `K = packages/kernel/src`, `W = apps/web/src`. Commands use full paths.
Use one implementation worktree per PR. Execute tasks in order. Review authority and
replica changes individually. If using subagents, plan serial waves with the repository's
wave-planned-subagent-development skill before dispatch.

| Entry | Files and responsibility |
| --- | --- |
| Device settings | `K/devices/owner-decisions.controller.ts` POST machine-consents → `owner-decisions.service.ts` change. No grant exemption. |
| Exact command approval | `K/tools/approvals.service.ts` decide prelude and checked enable branch. No exemption, even for the requesting root. |
| First send | `K/conversations/permission-profiles.controller.ts` POST conversations/first-message → `conversations.service.ts` createWithMessage → `permission-profiles.service.ts` lockInitial and initialize. |
| Existing root | PATCH conversations/:id/permissions and POST devices/:id/delegations with conversationId → PermissionProfilesService.set → Delegations.setModeLocked. |
| Task | Same delegations POST with taskId → Delegations.grant under OwnerLock. Keep task revision, update timestamp and acting account checks. |
| Shared grant persistence | `K/devices/delegations.service.ts` writeGrant covers inserts, edits and unchanged scopes. `K/device-access/host-intents.ts` writes only hostServices and service. Leave it and withdrawal-only writers alone. |

**PR 1 ships T1 together.** Protect both existing switch writers and every grant writer,
including old requests, with actionable conflict copy. No auto-enable field yet.
**PR 2 depends on PR 1 and ships T2–T5 together.** Keep combined locks, validated input,
all adapters, replay, disclosure and race tests in one release. Never ship a client that
submits enablement before all serving kernels enforce the guard. A mixed fleet containing
pre-PR-1 writers cannot provide the guarantee. Each PR includes its own patch changeset
for `@capybara-hq/kernel` and the web image carrier `@capybara-hq/capybara`.

### Task 1 — Close existing writers together

**Files:** Modify the settings, approval and shared persistence files above, `K/errors.ts`
and `apps/web/messages/{en,zh}.json`. Create `K/devices/outside-switch.ts` and
`.changeset/guard-outside-switch.md`. Test the files in the command below.

**Interfaces:** Consume `DeviceOwner`, `ExpectedEnrollment`, `GrantScope` and the caller's
`KernelSchemaDb`. Export `readOutsideSwitch(db, who, enrollment): Promise<{enabled: boolean, revision: number}>`
and `assertOutsideEnableSafe(db, who, enrollment): Promise<void>` with those argument types.
Use `outside_grant_conflict` (409) for a blocking grant and existing stale-decision errors
for revisions. No target identifiers in the error.

- [ ] **1. Write failing tests.** Seed dormant rows directly, including a task with future
  starts and the asking root itself. For both switch writers, test each blocker separately.
  Exercise grant creation and unchanged edits without consent. Capture business state before each request.

```ts
// "settings and exact calls cannot wake dormant grants"
expect(response.statusCode).toBe(409)
expect(after).toEqual(before) // consent, grants, mode, approval, epochs, audits and outbox
expect(f.effects()).toBe(0) // command fixture
// "an old grant request cannot store outside access while off"
expect(off.statusCode).toBe(409)
expect(on.statusCode).toBe(201) // task POST with active consent
```

- [ ] **2. Run red.** Expect an unexpected enablement or accepted grant.
  `pnpm exec vitest run packages/kernel/test/devices/owner-decisions.http.test.ts packages/kernel/test/tools/permission-escalation.test.ts packages/kernel/test/sandbox/permission-profiles.dual.test.ts apps/web/test/device-page.test.tsx apps/web/test/approval-card.test.tsx`
- [ ] **3. Implement the shared check.** Require device write authority for enablement.
  Read the latest outsideSandbox consent by org, owner, device, machine and epoch, counting
  revoked revisions and using zero only for absence. Scan all unrevoked untimed grants
  for that org, owner and device under the lock. Validate stored scope and target identity,
  reject ambiguity, skip proven different enrollments and reject any matching outside scope.
  No pagination, run, start-time or task-activity filter.
- [ ] **4. Wire both enable branches before insertion.** Reuse readOutsideSwitch in ownerEvidence.
  Keep settings revision checks and publication, exact-call evidence, once scope and pending status on rollback. Preserve
  the existing approval transaction and command validity. Never apply this guard to denial
  or withdrawal. Add bilingual recovery copy directing the owner to narrow grants, leave
  auto or revoke task grants on the device and review again. Verify OwnerSections and ApprovalCard
  render that error and keep the pending command available for a fresh decision.
- [ ] **5. Gate writeGrant before its early return.** Require active consent for any
  resulting outside scope. Ordinary root writers hold shared device authority through
  commit, excluding the switch writer. Task writes already hold device write authority.
  Allow removal while off. In the existing dual-replica auto-edit fixture explicitly
  enable through settings before the initial grant.
- [ ] **6. Rerun step 2 green.** Include success after narrowing or revocation, exact
  command runs once, malformed scope blocks, revoked, dated, unrelated enrollment and
  non-outside rows do not block. Verify device controls remain usable.
- [ ] **7. Commit** the scoped files and changeset as `fix(devices): prevent dormant grants from gaining outside access`.

### Task 2 — Acquire device and root writes together

**Files:** Modify `K/sandbox/permission-authority-lock.ts` and the test below.

**Interfaces:** Extend `AuthorityLockIntent` with `{ kind: "write", level: "root", deviceWrite: true }`
as a root-only option on the existing union. Keep `acquire(subject: AuthoritySubject, intent: AuthorityLockIntent): Promise<void>`.

- [ ] **1. Write the failing test** with a devices table and matching fixture in the isolated lock schema.

```ts
// "one acquisition reserves a new root and excludes device writers"
await lock.acquire(subject, { kind: "write", level: "root", deviceWrite: true })
expect(() => lock.assertHeld("device", deviceId, true)).not.toThrow()
expect(() => lock.assertHeld("root", rootId, true)).not.toThrow()
```

- [ ] **2. Run red.** `pnpm exec vitest run packages/kernel/test/sandbox/permission-authority-lock.test.ts` must fail the device assertion.
- [ ] **3. Implement the intent.** Require both IDs. Acquire platform shared, org shared,
  device exclusive, root exclusive in one pass. Preserve missing-row reservation for a
  new root, org checks, no upgrades and no late acquisitions inside a run fence.
- [ ] **4. Rerun green** with foreign root, absent device, shared-to-exclusive upgrade
  and late acquisition refusals. Ordinary root writes retain shared device access.
  Exact-call device writes retain shared root access.
- [ ] **5. Commit** as `feat(kernel): acquire device and root authority writes together`.

### Task 3 — Confirm the switch and target atomically

**Files:** Modify `K/devices/{outside-switch,owner-decisions.dto,owner-decisions.controller,delegations.service}.ts`,
`K/conversations/{permission-profiles.service,conversations.service}.ts` and the tests below.
Reuse `permission-profiles.schemas.ts` nesting of DeviceGrant.

**Interfaces:** Add optional strict `outsideConsent` to DeviceGrant and flat DelegationInput,
outside persisted scope. Use `{ enabled: false, revision: number, enable: true } | { enabled: true, revision: number }`
with the existing revision validator. Extend T1's guard with optional server-derived
`except?: { id: string, revision: number }`. Add `deviceWrite = false` as the last
parameter to `PermissionProfilesService.lockInitial`, returning `Promise<void>`.

- [ ] **1. Write failing HTTP tests** for both profiles, both existing-root routes, first
  send and task create/edit. Exercise the off choice and an identical dormant scope.
  For first send, seed a dormant outside-sandbox grant on another root and separately
  on a task in the same enrollment. With the switch off, submit a valid explicit
  enablement using a fresh clientMessageId. Compare against the post-seed snapshot.

```ts
// "another target's dormant grant blocks first send atomically"
expect(blocked.statusCode).toBe(409)
expect(blocked.json().error.code).toBe("outside_grant_conflict")
expect(afterBlocked).toEqual(beforeBlocked) // conversations, messages, grants, consents and audits
expect(newRunOutboxRows).toHaveLength(0)
expect(dispatches).toHaveLength(0)
// "explicit off review enables only the checked target"
expect(savedConsent).toMatchObject({kind: "outsideSandbox", revision: 1})
expect(savedScope).not.toHaveProperty("outsideConsent")
expect(consentAudits).toHaveLength(1)
expect(deviceEpochAfter).toBe(deviceEpochBefore + 1)
// "a changed off revision cannot reopen consent"
expect(stale.statusCode).toBe(409)
expect(afterStale).toEqual(beforeStale)
```

- [ ] **2. Run red.** Expect rejected new fields or missing consent.
  `pnpm exec vitest run packages/kernel/test/devices/owner-decisions.http.test.ts packages/kernel/test/conversations/permission-profiles.http.test.ts packages/kernel/test/tools/permission-escalation.test.ts`
- [ ] **3. Parse and forward the review.** Preserve it in the device controller's flat
  conversion and setModeLocked. Reject evidence without outside scope, off without
  explicit enable, or enable on an already-on snapshot. Never accept a client exemption.
- [ ] **4. Select T2 before locking.** For explicit off confirmation pass the flag from
  first creation to lockInitial before inserting the root and from set's ordered fence
  prelude before setLocked. Reuse held claims in initialize. Resolve org membership and
  lock the personal device row first, then acquire authority in T2 order before target
  rows. Settings and task decisions keep OwnerLock's device writer then machine rows.
  Command decisions retain their ordered prelude. Never call OwnerDecisions.change
  from inside a grant transaction or lock unrelated roots during the scan.
- [ ] **5. Validate and write in writeGrant.** Under held locks recheck owner, provider,
  availability, enrollment, ceiling and pending reductions, target, preview, profile,
  task and prior grant versions. Treat all off-to-on decisions as writes, even if
  scope is unchanged. Match the reviewed state and revision against T1.
  Missing evidence retains T1 behavior. Exempt only the locked prior ID and revision
  proven to belong to this exact root or task revision and enrollment. First send,
  settings and exact calls exempt nothing. Check before any unchanged-scope return.
- [ ] **6. Commit effects in the same transaction.** Use the retained or new grant ID
  and revision for linkage. On enable insert one consent at prior revision + 1 and
  audit `device.owner_consent_changed` with session actor, enrollment, kind, device,
  revision and target linkage. Publish device authority once via
  `publishLocked({orgId, deviceId}, "device", false)`, coalescing existing task publication.
  Preserve D1 profile and grant audits, root effects and outbox. Unchanged scope can
  still enable and publish. Reusing active consent creates no consent audit.
- [ ] **7. Rerun green** including wrong owner, token, stale preview, changed task,
  ceiling off, pending reduction, off-on-off, another root blocking a task and the
  converse. Force failure after insertion and assert full rollback. Execute a reviewed
  command, leave auto and check dependent stop with retained switch. Then explicitly
  withdraw the switch and verify cross-target invalidation.
- [ ] **8. Commit** as `feat(devices): confirm outside consent with the reviewed auto grant`.

### Task 4 — Prove replay and replica isolation

**Files:** Extend the two test files below. Inspect `K/conversations/conversations.service.ts`
createWithMessage and findCreated. Keep the existing hash of the whole permission selection.

**Interfaces:** Consume T3's `outsideConsent` and the existing `clientMessageId: string`.
Use the dual fixture's ownerA, ownerB and blockedWriter. No new production interface.

- [ ] **1. Write tests** using the existing concurrent first-send barrier before lockInitial,
  and real PostgreSQL blocking observations on the same device in each race.

```ts
// "a lost first response cannot re-enable withdrawn consent"
expect(replay.json().conversation.id).toBe(winner)
expect(replay.json().event.id).toBe(first.json().event.id)
expect(afterReplay).toEqual(afterWithdrawal) // grants, consents and decision audits
expect(effectiveExecutionsForMessage).toHaveLength(1)
expect(changedIntent.statusCode).toBe(409)
// "two targets cannot both confirm the same off revision"
expect([a.statusCode, b.statusCode].sort()).toEqual([200, 409]) // two PATCH requests
expect(activeOutsideTargets).toHaveLength(1)
```

- [ ] **2. Run** `pnpm exec vitest run packages/kernel/test/conversations/permission-profiles.http.test.ts packages/kernel/test/sandbox/permission-profiles.dual.test.ts`.
  Confirm the new requests fail against PR 1 without T3. Existing replay behavior may
  already pass with T3. Do not rewrite working deduplication.
- [ ] **3. Exercise both orderings.** Lock the personal device row FOR UPDATE in a fixture transaction,
  queue two root confirmations on different replicas, observe the blocked writers,
  then release. With both reviewing off, only one may commit. Repeat with a task POST
  and then a settings POST against the root PATCH. Accept the winning route's normal
  success status and require 409 for the loser. Separately race a reviewed
  on-scope edit with withdrawal of that active switch. Require final off and no surviving
  outside delegation, regardless of which writer won. Verify revisions and audit counts. Release barriers in finally.
- [ ] **4. Verify first-send controls.** Require one 201 and one 200 for identical
  concurrent submissions. After withdrawal replay the exact bytes, then change only
  the reviewed revision under the same key. Require one message, one consent enablement
  and one effective execution for that message. Preserve findCreated's replay call to
  ensureRunAfterCommit via startRun. Simulate a missed initial start and verify replay
  can recover it. Allow repeated recovery calls. Replay
  must never reopen consent, issue a grant or repeat a decision audit. Keep winner lookup
  before permission application and on uniqueness conflict. Rerun step 2 green.
- [ ] **5. Commit** as `test(kernel): cover auto consent races and first message replay`.

### Task 5 — Disclose the device effect and submit once

**Files:** Modify `W/lib/query/owner.ts`, `W/components/Grant.tsx`,
`W/components/conversation/{PermissionPicker,NewConversation}.tsx` and
`apps/web/messages/{en,zh}.json`. Reuse `W/lib/query/devices.ts` deviceQuery,
`W/lib/permissions.ts` and `W/components/conversation/first-message-attempt.ts`.
Update `apps/web/test/support/owner.ts` and tests below. Add `.changeset/device-auto-consent.md`.

**Interfaces:** Mirror T3 in `GrantInput.outsideConsent`. Keep `confirm(input: GrantInput): void`,
nested deviceGrant for conversations and flat issueTaskGrant for tasks.

- [ ] **1. Write failing tests** for first send, live scope edit and task confirmation.

```ts
// "the summary discloses device-wide enablement before confirmation"
expect(screen.getByText(en.owner.enableOutsideDevice)).toBeTruthy()
expect(grant.outsideConsent).toEqual({enabled: false, revision: 0, enable: true})
expect(settingsPosts).toHaveLength(0)
// "a consent-only refresh invalidates the reviewed choice"
expect(confirm.hasAttribute("disabled")).toBe(true)
```

- [ ] **2. Run red.** Expect the old disabled checkbox or missing summary.
  `pnpm exec vitest run apps/web/test/permission-picker.test.tsx apps/web/test/permission-live.test.tsx apps/web/test/new-conversation-page.test.tsx apps/web/test/first-message-attempt.test.ts apps/web/test/automations.test.tsx apps/web/test/device-page.test.tsx`
- [ ] **3. Update GrantDialog.** Read deviceQuery's device.provider.declarations.outsideSandbox
  and machineQuery's ceiling.outsideSandbox. Require both for selection and keep removal
  possible. Bind the declaration and the switch state and revision to the review snapshot. Treat a revoked row as off at its actual revision.
  Preserve pending, retirement and stale gates. Show `owner.enableOutsideDevice` outside
  the disclosure when selected and off. Explain that the device switch applies across
  the owner's targets and stays on after leaving auto. Replace obsolete `needSwitch`
  copy in both locales. Keep default choices unchanged.
- [ ] **4. Submit only the reviewed payload.** Omit evidence if unchecked. For active
  consent send the on snapshot without enable. Keep the existing single mutation,
  invalidate machine-consents and delegations on success and refresh on conflict.
  Preserve first-message byte retries on unknown outcomes and require review after
  refusal. In TaskGrant show the T1 error through useErrorMessage before the generic
  409 stale fallback. Test the specific message on task, first-send and root errors.
- [ ] **5. Rerun green** with cancellation and unchecked controls, provider unavailable,
  ceiling off, on reuse, revoked revision, stale refresh, both locales and unchanged
  retry bytes. Verify no extra settings request and no authority change before send.
- [ ] **6. Commit** the UI, tests and changeset as `feat(web): disclose device consent in auto mode review`.

## Per-PR verification

- [ ] Run each included task's green command on the combined diff and `pnpm verify --fast`.
  Require passing output including i18n, platform operations and org filtering.
- [ ] Run `git diff --check origin/main...HEAD` and inspect the changeset and file list.
  Verify all outsideSandbox consent insertions and delegation insert/update paths against
  the entry table. Keep the trust-boundary tests with their respective PR.
- [ ] Record the exact commands and results for review. Require focused integration
  and dual-replica coverage even when fast verification skips those projects.
