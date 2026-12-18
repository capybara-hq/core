# Device Service Stop Progress Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Establish whether independent service cleanup can preserve admission ownership and exit evidence, and reproduce the first failed proof without changing product behavior.

**Architecture:** Capture existing work synchronously at the cause of the sweep. Follow only its derived work through the existing per-name queue, share compatible physical attempts, and reconcile each caller independently. Require proof before any destructive action or claim of safe handoff.

**Tech Stack:** TypeScript, Node.js promises and AbortSignal, pnpm, Vitest.

**Spec:** [Device service stop progress across overlapping sweeps](../specs/2026-12-16-device-stop-progress-design.md) at `a037ddb87` (behavior approved at `85368b127`). Read alongside [D1 Task 8](2026-12-15-device-grants-without-duration.md#task-8-keep-running-work-and-fence-new-starts).

## Global Constraints

- Draft for review, Refs #1556. The three design decisions are approved. Product work is frozen. Only the evidence round below is submitted for approval.
- Use `5f6613b1c` for behavior and line numbers. The documentation branch lacks #2107. `8ea3ac644` has the same `packages/device` tree (`5c9a0891f26aa1174ef9d32300c1f50a48ce7bdd`). Never implement against the older supervisor or replace the #2107 tests.
- Independent initiation and completion by scope are new behavior. No cross-name queue dependency, open-ended pursuit of new admissions, new fence, API, persisted state, verifier, timer or retry policy.
- Keep /10, original signals, connection fencing of pending launches, running-work ownership, placement checks, consent, network isolation, ordinary disconnect survival and deliberate non-restart. No change to 4004 ordering, legacy drain, disposal, logout or exit codes.
- Use English, existing test files, injected fakes and temporary state. No real devices, service processes, credentials, live deployment, sleeps, per-test timeouts or retries. A fake result cannot certify either platform.
- Use the repository worktree workflow after approval. Keep baseline controls separate from reproductions. Never commit red tests, skip assertions or change a baseline expectation.

## Review Focus

1. Reentrant logging installs a replacement dispatch before fallback starts. Its marker and controller survive (Task 1).
2. One process contains trees from different admissions. An old sweep cannot even enter withdrawal (Task 1).
3. An old operation publishes after its caller returns. Only its own descendants remain eligible (Task 2).
4. Removal from the live map races a shorter grace and a second sweep. Preserve each physical attempt's outcome (Task 3).
5. A first verification consumes the token required by the other caller. The latter keeps its failure (Task 4).

---

## Attribution rule and the baseline assertion

Rule (spec, "Before entering `withdraw`" and the coverage rule from 85368b127):
complete per-generation attribution preserves stops and receipts. Missing or mixed
attribution keeps the stop pending and reports. There is no whole-host or whole-process
withdrawal in that case.

**The current assertion is wrong under the rule.** In `test/host-services.test.ts`
1980-1988 and 2020-2035 the atomic invalidation control ensures a host with a separate
operation signal, publishes a marker using another controller and calls bare
`store.reserve(tree)`. It then requires one fake host stop (`f.host.stopped` is 1) on both
the failed-invalidation and pending variants (1985-1988, 2033-2035). A bare reserve
carries no attribution, so under the rule that stop is forbidden. These assertions
become a red test: the original expectation stays as the failing baseline until the
product change, then flips to `withdraw` not called, `f.host.stopped` 0, the pending
IDs unchanged and the pending diagnostic. Neither a process scan, a token, one live host
nor a matching directory supplies attribution.

**Missing product evidence.** `Placements.reserve(admission, true)` (`services/placements.ts`
205-245) records a pending tree and its unsent state. `dispatch` (`services/supervisor.ts`
1658-1706) removes unsent before the generation is published and before the first write
attempt, and a repeated pending ID adds no record. The presence or absence of an unsent
entry cannot attribute an attempted write to a connection or generation. The plan
therefore adds a per-generation attempted-write record (Task 6), written by `dispatch`
before each write attempt, keyed by tree ID and dispatch generation, and read by the stop
path.

**Stop path.** `supervisor.ts` 1192-1228 marks the instance stopping, visits every pending
tree and stops the process in `finally` even when receipt recovery fails. Under the rule
it must not process-stop when attribution for any pending tree is missing or mixed
(generations from different admissions or authorities, or a tree with no attempted-write
record). It keeps the stop pending, preserves the pending IDs and reports the existing
pending diagnostic. With complete attribution it keeps today's order: fence reserved
trees, exact receipts, process stop, existing waits for `gone`.

No real-host experiments belong to this task or to the first round: all evidence comes
from the fake host fixture and the recorded cross-check
(`phase-evidence.md`, "Stop progress 5.3 cross-check"). The separate passing case with
three attempted envelopes `[first, first, replacement]` (1595-1606, 1623-1643, 1663-1678)
proves generation changes only at the envelope boundary. It is not proof of daemon
delivery, a production race or a stop outcome.

## Files and gates

Paths below are relative to `packages/device/`. All product files, including
`src/services/supervisor.ts`, are read-only. Test helpers stay within existing test files.
Use existing `test/host-services.test.ts` for marker, placement and exit evidence,
`test/service-network.test.ts` for sandbox queue and grace, `test/staged-device.test.ts`
for composed calls and `test/staged-session.test.ts` for admission controls.
`src/{staged-session,staged-connect,staged-device,server-ops,commands/start}.ts`,
`src/services/{ops,placements,host-launcher}.ts` and `test/{host-exit,start}.test.ts`
are read-only references and regression controls.

**Gate before activation.** Trace every affected entry below. Distinguish an unsettled
operation (retain ownership and observe its eventual result) from an already returned
failure with missing proof (preserve evidence and reject through the existing path).
No synthetic success, status variant or fabricated durable debt. If an unsafe action
can be skipped and the caller safely retains responsibility, reject with the existing
pending error. Where rejection still permits unsafe admission or teardown, **stop
implementation at the reproducer**. Report the trace, affected entry and missing proof
for a separate ruling. Do not connect the changed common method for a subset of
indistinguishable callers. The later sections describe conditional review criteria only.

### Caller audit at the behavior baseline

`S` denotes `src/services/supervisor.ts`, `D` denotes `src/staged-device.ts`,
`C` denotes `src/staged-connect.ts` and `J` denotes `src/staged-session.ts`.

| Cause and original authority | Existing isolation to establish | Failure propagation and stop point |
| --- | --- | --- |
| Socket abort, J605–606,815 and S595,637–652 | Capture the outgoing dispatch object, signal, generation and directory set before discard. Successful invalidation keeps running hosts. A failed marker can outlive its socket. | One existing 10 s fallback. Its rejection logs pending. Socket close does not wait for it. Stop if protecting a new connection needs delaying it or attributing unknown old trees. |
| Different signal in `publishGeneration`, S586–601 | Preserve supersession and the same outer capture before the first discard and warning. A nested warning can publish a third generation. | Failed invalidation refuses the outer publication with `Host cleanup pending`. The detached fallback cannot discard the nested generation. Apply the same isolation gate as on abort. |
| Host ceiling reduction, D538–554 and `server-ops.ts` 137–140,252–260 | Check the applied consent reduction, existing reduction ordering and host binding through final verification. The command drain and a momentary consent read alone cannot exclude local reapproval, another binding or revival. | On rejection skip `consent.complete` and return the existing failed response. The reduction chain catches errors for sequencing. Stop if sustained exclusion through the global sweep cannot be shown. |
| Instance create, suspend and destroy, D556–577,643–669 | `change` serializes transitions. Capture affected sandbox work at suspension. Verify provider ownership and the suspend drain against pending producers. Hosts stay independent. | A service rejection skips subsequent command stop and settlement in `suspend`. The transition tail absorbs rejection and a later resume can check command settlement and end the drain. Stop if safe reuse depends on remembering a new failure state. |
| Machine or terminal `cancelOwners`, C179–202 and D670–711 | C closes launches and marks draining. D can also be called directly. Snapshot sandbox work only. Keep the independent command attempt, late backend lookup and pending tags. | D returns failures via `AggregateError`. C reports incomplete cleanup. D stores `cancelling = run.catch(() => {})`. `resumeAdmission` awaits this fulfilled tail then calls `endDrain`. Stop if earlier completion or rejection could expose unreconciled work. |
| Legacy settlement, J558–606 and D497–537 | Check the original /8 identity, pre-ready challenge, no admitted or running session work, original evidence and existing 25 s stop drain through verification. | `Promise.all` may reject while the sibling still runs. J converts rejection to false and refuses unverified ready on the challenged socket. Only existing exact success may end the drain. Stop if a sibling or subsequent session can escape this coverage. |
| Provider-off 4004, C382–408 | Keep the conditional kernel-stop reset and `resumeAdmission()` before the inclusive 10 s stop, both in the existing join. An owner drain stays. The old session alone gives no exclusive right over later work. | Stop failure only logs. `finally` ends the session for reconnect. Neither rejection nor resume certifies reconciliation. Stop before changing this path if safety requires postponing resume, blocking reconnect or transferring ownership. |
| Terminal disposal, D713–728 and `commands/start.ts` 265–313 | Check the constructed device's actual users, including an overlapping 4004, before relying on exclusive shutdown. Construction failure has no device. Include initialization failure, early stop and both outcomes of `conn.done`. | `finally` attempts containment disposal, namespace stop and outer disposal even after failure. Initialization swallows disposal failure and returns 1. Early stop logs it and returns 0. The connection finalizer logs it. Synchronous connect construction precedes that finalizer. Stop if safe release needs a new lifetime, a different catch or a new join. |

**Known proof gaps.** S1246 receives only a signal. S1351 receives a boolean and an
optional signal. Direct inclusive calls cannot distinguish legacy, disposal and 4004
from these values. Never guess by deadline, stack, current map contents or absence of
a socket. The same limitation applies to suspension versus cancellation. Use only
facts common to the indistinguishable callers. There is no general proof here of
caller-held exclusion through verification or of a safe handoff after rejection.
Require the traces above before enabling changed completion. A need for a cause
parameter, admission barrier or lifecycle rewrite stops this plan.

### Producer audit

- J180–187,644–728 and `services/ops.ts` 295–354 pass the original `launches.signal`
  for ensure and admitted requests. Preserve signed-answer waits and generation checks.
  A request still waiting outside S cannot be invented from S's queue. Prove exclusion
  or stop if the cut must cover unobservable upstream work.
- S751–893 serializes explicit ensure and replacement. `ifRunning` returns status for
  a live host and can restart a sandbox. Track the source instance and actual output.
  Preserve the existing qualified replacement checks including named verification.
- S1504–1527,1606–1715 serializes ordinary requests and streams. Only a non-route,
  non-admitted dial failing with `ENOENT` or `ECONNREFUSED` can revive. The signal
  passed into `revive` can be an operation signal. Inherit proven source identity,
  never infer connection authority from it. Admitted dial failure abandons unsent
  reservation and throws. Route calls `open()` directly and rethrows dial failure.
  Neither branch revives. Track reservation and dispatch effects separately.
- Qualified stop, reconcile, revoked consent watch, tree control, network retirement
  and direct process stops (S1049–1092,1134–1167,1300–1314,1417–1435,1528–1551)
  retain their guards. Account for overlapping same-instance work. Never give a sweep
  their authority, convert them to producers or bypass their own checks.

## First round for approval

Use the existing temporary fixture, fake launcher and marker publisher in
`host-services.test.ts`, `fixture` and `stopGate` in `service-network.test.ts`,
and injected staged dependencies and fake kernel in the staged tests. Give new cases
the prefix `device stop progress`. Record method entry and actual fake effects separately. Use deferred
entry, release, rejection and exit promises. Observe errors immediately. For a
negative ordering assertion drain already submitted work with the existing
`setImmediate` pattern, snapshot counters, release all gates in `finally` and await
every started promise. Never make the red case depend on a timeout. No exported test hooks.

**Order and stop rule.** Only Task 5.1–5.3, read-only entry tracing, isolated
fake controls and an uncommitted first reproducer are in scope after review.
At the first failed or unconstructible proof, stop, preserve the trace and report
the cause, identities, requested reuse, actual effects and missing evidence.
The known reservation conflict already closes the product gate. Its narrow baseline
reproduction is allowed within this round. No later gate is authorized by that
exception. Do not run the remaining cases to accumulate failures. After a separate
ruling the sequence is entry gate, then Tasks 1–4 red tests and proofs, then a new
review of the complete change. No product edits anywhere in this round.

### Task 5: Baseline evidence before any supervisor change

**Files:** Use only `test/host-services.test.ts` for 5.2 and 5.3. Keep fixtures local.
Use a clean implementation-baseline worktree after approval. Run commands from its root.

- [ ] **5.1 Trace without editing.** Run `git diff --exit-code 5f6613b1c 8ea3ac644 -- packages/device`
  and `git grep -nE 'stopHosts\(|stopAll\(' 5f6613b1c -- packages/device/src`.
  Expect identical device sources, two definitions and seven call sites. Follow the
  shared transition and both invalidation triggers in the caller table. Save the
  cause and actual error consumer per path. Flag unknown coverage explicitly.
- [ ] **5.2 Isolate controls.** Keep the unmodified #2107 control green. For
  `device stop progress admitted tree control` use the temporary host fixture,
  same connection signal as the launch signal for ensure and request, real reserve
  and dispatch and an in-process service. Observe a decoded launch for exactly
  that tree, its dispatch generation matching the marker and the exact stop receipt
  through `supervisor.control({ kind: "stopTree", ...tree }, signal())`. Use an
  injected launcher decoding both first frame and body. The default echo response
  alone cannot prove tree acceptance. Assert `expect(launches).toEqual([tree.treeId])` and
  `expect(store.read(name)?.stopped).toContain(tree.treeId)`. Use the real
  admission shape at `host-services.test.ts` 1623–1643. Record the trace externally
  to the supervisor. Never write owner metadata, stub an authorization result,
  retrofit the old fixture or infer that production can read the test observer.
  Run `pnpm exec vitest run packages/device/test/host-services.test.ts -t 'atomic invalidation|device stop progress admitted tree control'`.
  Require the originals and independent control green. Only independently passing
  controls with their isolated helpers may be proposed for a separate test-only
  commit before creating a red case. Otherwise keep them local.
- [ ] **5.3 Reproduce the known blocker, red first, and stop.** In a separate uncommitted
  `device stop progress unattributed reservation` case mirror the original sequence
  (separate operation signal, other-controller marker, bare `store.reserve(tree)`) and the
  first marker failure. Observe the fallback until its terminal diagnostic. Capture
  withdrawal entries, process calls and pending IDs before teardown. Assert the rule:
  `expect(withdraw).not.toHaveBeenCalled()`, `expect(f.host.stopped).toBe(0)`, unchanged
  pending IDs and the pending diagnostic. Add the same case for the pending variant
  (2020-2035). Run
  `pnpm exec vitest run packages/device/test/host-services.test.ts -t 'device stop progress unattributed reservation'`.
  Expect red on the baseline: withdrawal entered once and `f.host.stopped` is 1. Report
  both incompatible traces (original assertion versus rule). An unexpected pass requires
  explaining the discrepancy. Do not edit the original 1985-1988 and 2033-2035
  assertions in this round. Leave the reproduction uncommitted. **End the round here
  at the latest.** No real-host experiment.

## Entry gate after resolution, outside the first round

The following are review criteria for later authorization. Before any scheduling
change, prove every caller row including verification and progress. Evaluate rows
one at a time and stop at the first gap. A green control for another caller cannot
clear it. Use `test/staged-device.test.ts` with `FakeKernel`, injected in-process
`echoLauncher` instances and fake containment and namespace dependencies. Avoid
the real-process `serving()` fixture. For session cases pass the same real supervisor
as `opts.services` across sockets in `test/staged-session.test.ts` 169–229.

### Prove actual reuse in the same trace

For each `device stop progress reuse` variant retain an observable old obligation
through the new attempt. Use a real temporary pending tree and launch record or
a still-live fake sandbox with its original resource. Record the old identity,
admission response, actual new dispatch or resource access, old callbacks and
evidence before release and after settlement. Run a clean counterpart proving the
new request can reach the target. Require either demonstrated exclusion through
verification or disjoint effects with the old obligation preserved. If a protected
resource is usable before reconciliation, a successor is touched, evidence vanishes
or the proof cannot be constructed, stop. A logged error, reconnect, status flag,
`endDrain` or disposal count alone cannot pass any row.

| Entry trace | Actual attempt while the original obligation remains observable |
| --- | --- |
| Abort and connection replacement fallback | Trigger each real invalidation failure. Hold old host G, remove H1, reconnect, run H2 and a distinct new name and exchange requests. Release G and repeat the requests. Require old pending and no effect on either successor. Use Task 4's separate effect checks. |
| Create, suspend and destroy | Fail sandbox cleanup with its process still live. Invoke resume through the serialized transition and issue a same-resource ensure and request, including after failed create. Check actual launcher entries, socket owner and outstanding stop after resume. |
| Lower ceiling | Lower both settings. Reject outside-stop while host work remains held, then reverse the sibling failure. Through the temporary consent store attempt reapproval and a new admitted request. Check binding, delivered frames and both debts after releasing the sibling. |
| Machine stop and resume | Keep failed sandbox cleanup or a pending command tag. Await the exposed cancellation rejection, call resume and submit new work against the same backend. Check real launch and resource access even when the swallowed tail fulfilled. Preserve the direct sandbox-only no-host control. |
| Legacy settlement | Fail one sibling in the settlement join while the other remains held. Try ready on the challenged socket and a subsequent session with the same temporary device state. Attempt an admitted operation and observe delivery, retained proof and drain ownership. Reverse which sibling fails. |
| 4004 then terminal disposal, and terminal disposal then 4004 | Synchronize on actual inclusive entry and a held physical attempt before triggering the other caller. Keep an outstanding tree or exit. Attempt reconnect dispatch and access the same fake containment or namespace from surviving work after rejection. Record disposal and reuse in order. If actual terminal sequencing precludes one order, report it separately from a direct supervisor overlap. Never force the caller order by rewriting its lifecycle. |
| Initialization failure, early stop and connection completion or failure | Inject each existing start path with an unreconciled resource. Exercise its late user or next constructed fake device against that same resource. Record actual use, release, errors and original exit behavior. Treat a synchronous connect throw before the finalizer separately. |

### Service-tree admission and progress gates

In `device stop progress tree reconnect` keep the existing exec/kill test near
`staged-session.test.ts` 470 as a command control. Use `serviceRequest` with real
`service.ensure` and admitted `service.request` launch frames. A test-local fake
service decodes the first envelope and body, records accepted tree IDs and tracks
live trees independently of the host process. Record each exact stop control and
hold its reply. Counting calls to ensure, writing a marker or observing a command
launch cannot demonstrate tree delivery.

1. Launch tree A once and await its accepted frame. Hold an earlier same-name
   operation inside the serialized dial. Enqueue B behind it and observe B's enqueue
   before disconnect. Reconnect on the preserved session, release the predecessor
   and await actual old queue settlement. Assert `expect(accepted).toEqual(["A"])`,
   no B launch or retry, A still live and zero tree or process kills before revoke.
2. Send the qualified `stopTree` reduction for A. Wait for the service to receive
   the exact tree ID, withhold acknowledgment and reconnect with that reduction
   outstanding. Attempt launch C while blocked. Require denial and no C frame.
   Release the matching receipt and await the reduction result. Submit a fresh
   launch D and require `expect(accepted).toEqual(["A", "D"])`, one A stop and
   receipt before D delivery. Keep signed-answer waiting distinct from launch denial.
3. For `device stop progress staged scope` block X **inside the injected sandbox
   launcher** after entry, ignoring abort until explicit release. Deliver 4004.
   Observe the real inclusive `stopAll` call through a forwarding spy and drain
   submitted turns before sampling actual H process entries. Require one before
   releasing X and one total. The wrapper at `staged-device.test.ts` 1344 blocks
   outside S and cannot establish this. Repeat terminal-first only after actual
   supervisor entry. Keep the direct `cancelOwners` host count zero.

For each authorized trace select the individual title with
`pnpm exec vitest run packages/device/test/staged-device.test.ts packages/device/test/staged-session.test.ts -t 'device stop progress tree reconnect'`
or its distinct reuse or staged-scope title. Record the first missing proof and stop.
At this gate establish caller coverage for independent progress and for every
global, named and watch effect. Stop here on missing coverage. The later Task 2
and Task 4 cases challenge those proofs before any product proposal.
No red or inconclusive isolation evidence is a pass.

### Task 6: Attribution record and stop-path gate (after the entry gate, red first)

**Files:** `src/services/placements.ts`, `src/services/supervisor.ts`,
`test/host-services.test.ts`. Not authorized in the first round.

- Add a per-generation attempted-write record to `Placements`, for example
  `markAttempted(treeId, generation)` and `attempts(treeId): readonly number[]`
  (exact names at implementation). `dispatch` writes it before the first write attempt
  of each generation, including a repeated pending ID. `reserve` does not write it.
- Stop path: before `withdraw`, require that every pending tree has an attempted-write
  record covering the captured authority's generations and no generation from another
  admission. Otherwise skip `withdraw` and the process stop, keep the pending IDs and
  report the pending error.
- Red tests first, in this order, each run red on the baseline before its fix:
  1. `device stop progress unattributed reservation` (5.3): bare reserve keeps `stopped` 0.
  2. `device stop progress mixed attribution`: two trees, one dispatched under the captured
     authority and one bare reserve, expect `stopped` 0, both IDs pending, no receipt.
  3. `device stop progress repeated id new generation`: one ID, generations
     `[first, first, replacement]`, expect the record to list all attempted generations and
     the stop to be withheld while the replacement's coverage is unproven.
  4. `device stop progress complete attribution`: admitted tree control (5.2) still gives
     `launches` equal to `[tree.treeId]`, the receipt in `store.read(name)?.stopped` and one
     process stop.
- Then rewrite the 1985-1988 and 2033-2035 assertions of the original atomic invalidation
  control to the rule (`stopped` 0, pending diagnostic), in the same commit as the fix.

## Conditional review cases after the entry gate

These cases describe what a future review would require. They grant no implementation
authority. For isolated baseline reproductions use the corresponding full test title
after `-t` with `pnpm exec vitest run packages/device/test/host-services.test.ts packages/device/test/service-network.test.ts`.
Distinguish a documented progress failure from an unproved safety invariant. Keep
either uncommitted and stop at the first failed gate.

### Task 1: Original authority and complete effect scope

In `test/host-services.test.ts` use `device stop progress reentrant invalidation`
for both outer invalidation triggers. Record the outgoing dispatch and start
controllers before the first discard. Reenter from the first warning, publish a
new dispatch and start new work. Hold the injected launcher after its internal
`startCtl` registers. Observe that controller's own signal and abort calls through
a test-local read-only spy, then release and require successful launch and a real
echo request. The external connection signal alone cannot distinguish a wrongly
aborted internal start. Check the new marker survives, exactly one fallback runs,
the replacement caller receives `Host cleanup pending` and a throwing logger cannot
mask the first discard failure or initiate another stop.

For `device stop progress mixed tree authority` use two actual admissions from
distinct connections on the same live host and placement. Delay the old turn
until both effects exist. Require zero `withdraw` entries, no stopping flag,
no process stop or tree mutation, and pending old evidence. Split unknown evidence
from this mixed case. Keep the separate fully attributable control from Task 5.2.
If the ordering cannot arise under the real queue, report that limit without
fabricating ownership.

### Task 2: Independent initiation and finite membership

Use separate `device stop progress independent names` fixtures in `test/host-services.test.ts`.
Count effects per instance, take snapshots before each subsequent caller, and
observe fulfillment or rejection of each promise separately.

- With X held inside its launcher, call host-only alone. Require H withdrawal and
  completion under proven coverage while X stays held. Run sandbox-only alone with
  running S and starting X. Require S entry before X is released and completion
  only after X's clean cleanup. Run inclusive alone and require both entries before
  releasing X. Reverse the blocked kind with a host producer and a sandbox target.
- In fresh traces hold H first in stop and separately in exit. Host-only first
  must enter H before sandbox-only is issued. Sandbox-only first must enter S before
  host-only is issued. In each order require one physical entry each before adding
  any inclusive caller. Release X cleanly with H held. Sandbox-only must fulfill
  while host-only and inclusive stay unsettled. Release H and check both remaining
  callers under covered evidence. Repeat with two inclusive callers. No inclusive
  call may supply a missing earlier attempt.
- In `device stop progress captured producers` record the enqueue, source,
  publication, cleanup error and verdict per name and round. Use the following
  separate traces. Observe the real queue promise after a caller has detached.

| Source and ordering | Observable result |
| --- | --- |
| Old ensure E1 queued before the cut, earlier queue item rejects, E1 caller cancels | If E1 publishes R1, the captured sweep still accounts for R1 once. On clean cleanup it can fulfill. If readiness cleanup fails after removal the sweep retains that failure. The detached caller stays rejected. |
| Old admitted ensure E2 already queued behind E1 for the same name | Record which generation E2 actually replaces. A replacement stop of R1 belongs to E2 and cannot be counted twice. A published R2 has its own outcome. If E2 fails before publication there is no fictitious R2. A failed R1 cleanup remains attributable to R1 even if R2 succeeds. |
| Ordinary connection already queued with old source H1 and proven authority | A lost socket can derive H2 through revival. Record the source and new identity. An eligible H2 stop failure rejects the capturing sweep absent exact recovery. A later independent round after settlement can retry only its own remaining obligations. |
| Fresh authorization E3 queued behind early withdrawal while unrelated G blocks | E3's R3 and a fresh name serve requests and receive zero old stops. When G settles, the old caller fails pending if verification could affect either successor. A separate authorized sweep may capture R3. |

In a clean E1/E2 run require both eligible ensure calls to report their own results
and the sweep to fulfill only after both outcomes. In the failed variant reject E2
on its own failed replacement, require the sweep to retain the cleanup failure and
keep E1's settled result unchanged. A fresh E3 succeeds independently. On revival,
check the original request result separately from the sweep's exit evidence.

For `device stop progress dial branches` inject `ENOENT` and `ECONNREFUSED` separately.
Ordinary request and stream can each enter revival once. Failed admission abandons
unsent work without revival. A routed dial enters despite a held name queue and
rethrows without revival. Never use operation-signal equality as connection proof.

### Task 3: Compatible attempts and independent exit

In `test/service-network.test.ts` 92–99, `stopGate` delays stop itself. Add a
test-local fake variant with **independent** deferred stop return and process
`exited`. Observe the real `running` record's `gone` settlement. For
`device stop progress escalation during gone` let graceful stop return, confirm its
return and the still-current record, then hold `exited` even if the fake socket
closes. Issue equal grace and two public zero-grace calls. Before releasing exit
require `expect(stop.mock.calls.map(([, ms]) => ms)).toEqual([2_000, 0])`,
no premature completion and no ownership release. Resolve exit, await actual
`gone` and check all individual results. Repeat with stop itself held and separately
with a replacement to exclude stale escalation. Track old failure even if the
shorter attempt succeeds. Test a synchronous throw and a later independent retry.

Run `device stop progress signal order` in the sandbox and host fixtures.
Check `Promise.allSettled` verdicts in caller order, entry counts and original
failure identity. Distinguish an intention that never initiated work from a
physical attempt that already failed. An aborted joiner cannot transfer ownership.

| Case | Expected result in initiator, joiner order |
| --- | --- |
| Live sandbox target, first aborted before its queue turn | rejected, fulfilled. Only the live caller starts |
| Second aborted before sandbox join | fulfilled, rejected. First remains owned |
| Either aborted after valid sandbox start or join | both fulfilled on clean physical completion, both rejected on physical failure |
| Host `stopHosts` initiator expired before turn, live inclusive joiner, clean evidence | rejected, fulfilled. Still fence and attempt stop and exit wait |
| Expired host-only joiner, live inclusive owner, clean evidence | fulfilled, rejected. No signal substitution |
| Interrupted host exchange with no receipt or recovery | both rejected. Pending tree retained |
| Interrupted exchange with exact receipt and no remaining launch debt | expired host-only owner rejects at final check. Live inclusive joiner can fulfill |
| Inclusive caller expires before failed-stop recovery or outstanding launch check | that caller rejects. No blanket abort check on clean inclusive completion |

### Task 4: Verify scope and both real completion orders

Use `test/host-services.test.ts` with a temporary placement store. D443–454,477
passes `verifyHostExit?: (service?: string) => boolean` to a destructive sweep
(`src/services/host-launcher.ts` 502–524,623–643). Neither form selects a token.
The fake records affected names and evidence before mutation. A stub returning
true cannot prove exclusion.

For `device stop progress destructive verifier isolation` fail the actual marker
invalidation on disconnect and observe fallback entry. H1 disappears while another
old host G blocks. Reconnect and admit H2 under H1's name and a new service N.
Verify both respond before releasing G. After G settles, require the old pending
diagnostic, unchanged successor markers and tree records, zero successor stops
and working H2 and N requests. Repeat for connection replacement. Separate the
following checks so an earlier rejection cannot make a later assertion vacuous.

- **Global.** Exercise `stopHosts` final verification. A new name alone rules
  out an unscoped sweep. Require zero global calls. A covered control reaches it
  only after the last eligible outcome and still rejects a failed withdrawal.
- **Named.** Use an inclusive call with a failed H1 withdrawal and delayed final
  checks. Exercise a same-name H2 and a different-token record without a live
  entry. Neither permits a named scan or H1 recovery. A matching isolated launch
  reaches named verification once. Test an outstanding placement without live work.
- **Watch.** Use an inclusive call with no earlier failure masking watch removal.
  Keep successor consent observation active through finalization. Inspect watch
  close counts and trigger a later real temporary consent revocation to prove
  continued observation. Only the fully covered lifecycle owner may unwatch.

For `device stop progress two rounds one token` fix A as the first inclusive caller
and B as the second throughout. Hold a single physical host withdrawal after
entry. Start B and establish that **both** subscribed to that same pending attempt
before releasing a unique rejection object E. Record the two observed failures
before reconciliation, one physical invocation, original token T, no live or
queued name at recovery and the actual order of named checks. Assert one physical stop and both subscriptions to E before any recovery. Require a real
temporary `confirmExit(name, T)` transition from the launch object to `"exited"`.

| Required order | Synchronization and expected result |
| --- | --- |
| A enters first and verifies first | Delay only B on a demonstrably B-only eligible obligation, leaving A's named verification fully isolated. Observe A's confirmation before releasing B. A fulfills, B rejects with E. |
| A enters first and B verifies first | Hold only A before its final check. Prove its separate obligation has already left B's eligible set while A still awaits it, or use an independently controllable existing per-caller completion boundary. Observe B's confirmation before releasing A. B fulfills, A rejects with E. |

For either order assert one named scan, no token restoration, and no second
destructive attempt. A pending stop missing from the live map is still owed.
An extra B-only task cannot delay A. Swapping labels, delaying an outer promise
after verification, manufacturing a missing obligation or adding a product hook
does not establish either order. S1367–1401 reconciles synchronously after the
join. If no real boundary exists or subscriptions cannot be observed, report
the precise order as unconstructible and stop. Never claim both orders from one.

Separate variants have distinct expectations. Missing or changed token, queued
reuse, aborted recovery or failed verification retains the original failure.
An unresolved tree after valid launch confirmation still fails tree reconciliation.
A later clean independent check with no failed attempt can accept recorded exit
subject to all remaining evidence. It may never use that state to erase E.

## Conditional direction only

No product file is authorized for editing. Only after every entry, progress and
isolation gate is proven and separately reviewed could an atomic change to S be
considered. The following describes the constraints on that future proposal.

- Capture scope and exact identities before outer discard, warning or abort.
  Track producers from enqueue through underlying cleanup, including derived
  publications. Prove whole-process coverage before withdrawal or joining it.
- Initiate per name without cross-name waits, keep serialization through actual
  settlement, and recheck identity at each turn. Preserve tree fencing, receipt
  recovery and independent attempts after a rejection. Never await the same
  queue from inside its turn or use global rescans to find successors.
- Share only compatible initiated work. Preserve the initiating signal, independent
  caller checks and exact-instance shorter grace before the public queue wait.
  Review all outcomes together before any shared method is activated.
- Before mutable verification require isolation through completion, including
  reentrancy. Keep host-only signal and global checks. Inclusive recovery requires
  the matching launch object, stopping instance, no live or queued name, live
  caller signal, safe named verification and required exit evidence. Retain
  captured tree checks and watch ownership. Reject unsafe effects as pending.
  Any need for new attribution, caller API, verifier, fence, timing or lifecycle
  behavior returns to the maintainer. No partial activation or pilot path.

## Later T8 validation boundary

A future approved implementation would require focused green controls and
`CAPYBARA_TEST_WORKERS=4 pnpm verify --fast`, then separate evidence on supported
Linux and macOS from `pnpm exec vitest run packages/device/test` in authorized
isolated environments. Include the Linux final consent fixture, proof replay
refusal, 60 s network cutoff, independent RPC timeout, offline continuity,
reconnect with and without revoke, and idempotent receipts. Missing platform
coverage stays open. Fakes cannot certify process-tree exit or Darwin assurance.
Keep the device minor changeset deferred to the coordinated PR after core SDK
release, provider releases and T11 drain rehearsal. No logout, credential removal,
production or release sign-off follows from this plan.
