# Device service stop progress across overlapping sweeps

Design approved for planning · Refs #1556 · D1 Task 8

Behavior baseline `5f6613b1c` includes same-grace sandbox stop sharing and the dispatch
diagnostics from `bf6671cbc`. This draft covers one `ServiceSupervisor` in one device process.

## Problem and required outcome

In `packages/device/src/services/supervisor.ts`, both `stopHosts` and `stopAll` await a
snapshot of every `starting` promise before selecting live services. Despite its name,
`starting` stores the tail of each name's serialization queue. It includes replacements,
network operations, connections that can revive a service, and withdrawals. Active start
controllers omit queued work. A caller can observe cancellation before that work ends.

Consider an abort-insensitive sandbox start X, a running host H whose stop or `gone`
blocks, and a running sandbox S. Moving H's withdrawal ahead of the snapshot in just
the host path creates a regression. A later sandbox-only sweep captures H's new tail.
Even releasing X can no longer get S stopped. A second snapshot also misses an ensure
queued behind H if it reads the map before the successor appears.

**A target may wait only for its own predecessors.** Each eligible service must receive
its stop attempt independently of other names, including work introduced by another
sweep. A sweep can still await all its own obligations before returning. No target queue
may wait for a sweep result, another name's queue, or a global verification pass.

## Proposed ownership and scope

| Caller | Eligible services | Entry action |
| --- | --- | --- |
| `stopHosts(signal)` | Host | Discard dispatch and abort active host starts |
| `stopAll({ includeHost: false })` | Sandbox | Abort active sandbox starts only |
| `stopAll({ includeHost: true })` | Both | Discard dispatch and abort both kinds |

Apply entry actions to the captured authority only. Never abort a newly installed
controller by name after a reentrant callback. Keep the current signals and grace
periods. Preserve the first discard failure warning even if a later discard succeeds.
A throwing logger cannot prevent cleanup. Direct host sweeps already own the cleanup decision
and start no additional fallback. Preserve the existing `invalidateDispatch` failure
fallback both on ordinary disconnect and when `publishGeneration` replaces a connection.
On failure the latter still refuses publication with `Host cleanup pending`.

A **sweep** owns a scope, an observed set of unfinished operations and a record of
outcomes. A **generation** is a particular `Running` object. For hosts retain its launch
token and placement identity with the outcome. A service name orders mutations. It
does not identify a launch or authorize placement retirement.

### Fix membership at entry by cause and authority

Take a synchronous cut before dispatch invalidation, abort callbacks or any await.
Record the reason, affected admission generation and service kinds. Include only
obligations attributable to that authority at the cut.

For both fallback paths, capture the original authority and obligations in the outer
`invalidateDispatch` before its first `discardDispatch` clears the active dispatch and
before `warnDispatch` can reenter. Carry that snapshot into fallback cleanup. Waiting
until `stopHosts` to capture it can select a new connection. The fallback must leave
any intervening dispatch intact. If the original scope cannot be proved, report old
cleanup pending without acting on the replacement.

- Capture current instances, queued and executing producers, pending attempts even
  after map removal, and existing launch, placement and tree obligations including
  those without a live process. Retain exact identities and unresolved results.
- Follow each captured producer through its actual completion, including child work,
  delayed publication, readiness failure, replacement and revival derived from that
  authority. Register derived work before retiring its parent. An old request executing
  after the cut remains old. An independently authorized ensure admitted after the cut
  stays outside, even for the same name, files or placement.
- Identify producers at admission. Explicit ensure carries its requested kind.
  An `ifRunning` restart or connection revival depends on its source generation.
  Resolve uncertain kind against that name's predecessor. A pure host withdrawal
  cannot produce a sandbox. Neither an active controller list nor the last queue
  promise identifies all producers.

A launch token identifies a process generation. It cannot establish which admission
authorized a request. Require provenance across queueing and derived work. If the
caller or supervisor cannot distinguish old from new, leave the old obligation pending
and refuse a clean handoff. Never infer authority from a quiet period, a repeated
name or the time a promise settles. No subscription to all subsequent admissions.

| Cause | Boundary |
| --- | --- |
| Failed dispatch invalidation on disconnect or connection replacement | The fallback can outlive the connection. Limit it to affected old work. A new connection's H2 and new names remain outside even while another old host G blocks. |
| Sandbox cancellation or suspension | Cover the affected sandbox work and its late effects. No host withdrawal or consent-watch change. |
| Full shutdown, legacy settlement or sustained disablement | The caller must hold the corresponding admission fence from before the cut through cleanup and verification. Continue enforcing any disabled policy afterwards. A sweep cannot release another caller's fence. |
| Provider-off 4004 | Preserve the reconnect path. Do not assume a terminal fence or extend authority across admission resume. A claim of complete shutdown requires the same caller-held exclusion as any full stop. |

The boolean `includeHost` selects kinds only. It does not prove exclusion. Caller
provenance and fence coverage must be demonstrated before implementation. If a path
cannot hold the necessary fence, only isolated old work is safe. Report unresolved
cleanup through the existing failure path. Changing when 4004 resumes or reconnects
requires separate approval.

### Dispatch independently and serialize mutations by name

Request a turn immediately for each eligible running name. Observe a captured producer
at its own queue boundary on both fulfillment and rejection, before a later mutation
can hide its output. Do not interrupt an in-progress launch's readiness cleanup.
Inspect every derived generation under its own identity. A stale turn skips a changed
instance and keeps its original outcome. It cannot retarget the current occupant.
Do not enqueue unrelated work to discover whether a name was eligible.

Before entering `withdraw`, prove under the name queue that the captured authority
covers the entire effect through completion. The method marks the instance stopping,
processes every pending tree in the placement and stops the process in `finally`.
Even the same `Running`, launch token and placement can serve trees from different
admissions. If any affected work belongs to another authority or coverage is uncertain,
skip withdrawal and keep the old debt pending. Filtering tree IDs alone cannot protect
other users of the process.

Within a turn use the guarded host withdrawal or sandbox stop body. Calling public
`stop(name)` from that turn would await itself. Preserve fencing of reserved trees
before blocking exchanges, exact receipts, process stop and existing waits for `gone`.
A queue turn ends with its own work. It never waits for another target's discovery,
verification or caller. Observe synchronous throws and rejections immediately and keep
each outcome even when the queue continues or the live entry disappears.

### Share physical work only

A queued intention has no result to share. Independently evaluate each interested
call at its turn. Record ownership atomically with actual initiation. Join only an
in-flight attempt for the exact instance, compatible action, authority, evidence scope
and grace. For hosts also require the same placement and launch token. Sharing conveys
only the physical outcome. Incompatible requests retain their own guarded turn and
recheck eligibility after settlement. No caller inherits another caller's verdict.

| Interleaving | Required behavior |
| --- | --- |
| First sandbox caller expires before its turn, second remains live | Preserve the signal check after the queue wait and live lookup. Reject the expired call when a target exists. No attempt started on its behalf. The live call can still initiate the stop. |
| First caller remains live, second expires before joining | Apply the second call's own preconditions. An expired sandbox call cannot claim the first result in place of its signal check. Leave the first attempt alone. |
| Sandbox signal expires after initiation or valid join | Keep waiting for the physical result. Existing sandbox stop has no post-stop abort check. Preserve each enclosing method's checks. |
| Host signal expires before withdrawal or during exchange | Preserve `withdraw` fencing and its `finally` stop and wait even with an expired signal. The initiating signal governs the exchange. A live joiner cannot replace it. Preserve interruption, exact receipt recovery and any remaining failure. |
| Host joiner expires while the initiator remains live | Leave the exchange untouched. Apply the joiner's own final and recovery checks, including the distinct rules below. |

For example, an expired host initiator can still start withdrawal. A live compatible
caller joins only after initiation and independently evaluates the result. If the
initiator fails before any work starts, the live caller retains its own opportunity.
An aborted waiter never releases ownership. Keep pending work registered until actual
settlement. A rejected attempt can leave unresolved evidence. No automatic second
attempt within that sweep. A later independent retry requires settlement and a fresh
authority check. An old completion may clear only its own registration.

At `5f6613b1c`, public `stop` waits for `starting` before consulting `sandboxStops`.
Holding the name through `gone` would hide escalation. Before that wait, check for an
exact registered sandbox attempt on the still-current instance under the applicable
signal and authority checks. Join equal grace or initiate the existing shorter-grace
escalation immediately, once per matching grace. Never bypass a replacement, escalate
a different instance or let escalation erase the first result. Ordinary same-name
queue ordering still applies when no exact attempt matches.

### Verify only the captured obligations

Join the captured work and all its derived outcomes for this scope. Keep independent
targets moving while any one remains pending. Finish discovery by accounting for each
producer and its descendants. No global rescan for new work. A skipped turn, timeout,
empty map or delivered signal supplies no exit proof. On macOS a setsid descendant that
lost its parent link between scans cannot be proven gone at all (#2078); only observed
escapees stay tracked by PID, so a verified host exit there assumes a reviewed service.

**Verification itself mutates state.** `staged-device.ts` wires `verifyHostExit` to
`sweepHostLeftovers` in `services/host-launcher.ts`. It can kill processes, confirm
exit, remove records and release containment. Its optional service filter selects a
name, never a token. Before any such call, prove exclusion across its entire effect
scope through completion, or use a demonstrably isolated equivalent. Global verification
requires global coverage. A named call is unsafe if a same-name successor may be
affected. Skipping H2 in the queue alone cannot protect it.

Without isolation, skip the unsafe operation and fail with the old debt pending.
Do not enumerate successors for recovery, clear their evidence, unwatch shared host
consent or claim clean handoff. Only the caller owning the whole watch lifecycle may
unwatch after its work settles and exclusion is established. Recheck placement,
launch and tree identity before mutations. Keep existing replacement authority checks.
A newly required token-specific verifier would be a separate contract decision.

- `stopHosts` checks its own signal after settlement, then requires safe global
  verification where configured, placement recovery and failure on any rejected
  withdrawal. A named check cannot replace required global proof.
- `stopAll` has no blanket final abort check. Preserve sandbox errors. Recovery of
  a failed host requires the original matching launch object, a stopping instance,
  no running or queued work for that name, a live caller signal, safe successful
  named verification and required exit evidence. Retain the signal check for
  outstanding launch objects and the final pending-tree checks, including entries
  without live instances. Never manufacture a receipt.
- Two sweeps may observe one failed withdrawal for token T. If A verifies T and
  `confirmExit` changes the launch to `exited`, B no longer has the matching launch
  object required for its own failed-stop recovery. B preserves its failure even if
  A succeeds. Never restore T, infer its identity from `exited`, or repeat a destructive
  scan to force convergence. This rule concerns recovery of a failure. It does not
  invalidate ordinary recorded exit evidence for a later clean check.

## T8 trade-offs and decisions requested

1. **Independent initiation and scope-specific completion are new behavior.** T8
   does not prescribe ordering across overlapping sweeps. S may stop before X settles.
   After X settles cleanly, sandbox cancellation may return while H still blocks.
   Host-only completion need not await X. Maintainers must decide whether callers
   waiting to resume may progress earlier under their existing admission rules.
2. **Decide how callers demonstrate authority and exclusion.** The finite cut protects
   fresh work but can leave old cleanup pending. Review whether existing provenance,
   fences and verification suffice for each cause. Stronger admission fencing or a
   narrower verifier requires explicit approval before planning.
3. **Approve compatible attempt sharing with independent verdicts.** A longer-lived
   caller may still observe an interrupted attempt or lack proof after another round
   verifies. No deadline extension, signal transfer, new timer, persistence or wire
   protocol is proposed.

This scope starts when the supervisor is called. Keep ordinary disconnect survival,
4004 provider-off reconnect and its existing conditional admission resume, owner drain,
legacy settlement, terminal exit codes and deliberate non-restart behavior. Preserve
independent command cancellation, late backend discovery and disposal ordering.
No sweep reopens admission or disposes resources. A permanently blocked eligible task
can still hold its caller. Bounded failure reporting, coordination of terminal disposal
with 4004, and recovery across process exit remain separate T8 work. This design
provides no logout verdict or credential-removal authority.

Legacy settlement proves /8 exits only by a later boot, on Linux and macOS: /8 commands
ran without recorded containment, so a descendant that left the session may outlive its
leader unobserved. On the same boot the device stops what it can prove ours, keeps the work
owed and tells the user to restart. The revoked-credential logout gate (`legacyWorkLeft`)
keeps the same blind spot by decision (2026-12-19): such a process cannot use the revoked
credential, the gap only affects local cleanup, and no boot witness is added before 0.1.0.

## Acceptance scenarios

Use deferred fakes with controlled release in teardown. Assert actual tree exchanges
or process stops, queue order, verification calls and settlement without timing bounds.

- Reuse the 4004 blocked-launch case. Count actual H withdrawal before X resolves.
  Run X/H/S in both sweep orders, blocking separately in stop and `gone`. S stops
  before X settles. Release X and confirm sandbox completion independent of H.
  Reverse the blocked kinds. Include repeated inclusive sweeps and both terminal
  and 4004 orders. Assert no premature verification or ownership release.
- Capture queued ensure, old revival and multiple derived generations. Delay publication
  beyond map removal. Include readiness failure, rejected predecessor and late cleanup
  failure. Count each eligible attempt and retain every unresolved result.
- Block old G after H1 withdrawal in disconnect fallback. Authorize H2 and a new name
  on reconnect before releasing G. Assert zero successor stops, unsafe global or named
  scans, watch removals and successor debt mutations. Old uncertainty fails closed.
  Repeat with unknown provenance and with a proven caller fence through verification.
- Fail marker invalidation during `publishGeneration` replacement. Reenter from the
  warning to publish a fresh dispatch and start a service. Assert the outer publication
  fails. For both replacement and disconnect, assert one fallback retains the original
  scope and the new marker, controller and work survive. Without proof of the original
  authority, expect pending cleanup.
- Mix old and freshly authorized trees on one instance and placement before its turn.
  Assert no entry into `withdraw`, stopping flag change, tree mutation or process stop
  by the old sweep. Old debt stays pending. Use a fully covered placement as a control.
- Exercise each signal row above, including reversed expiry, interrupted exchange
  with and without exact receipt, synchronous failure and a later guarded retry.
  Hold a sandbox sweep in `gone`, call public stop with equal then shorter grace,
  and confirm escalation before release. Repeat across replacement to exclude stale
  escalation.
- Let two rounds share a failed host attempt. Verify the same token in both orders
  with the first confirmation writing `exited`. Only the first may recover that failure.
  Vary missing or replaced token, pending tree, abort before recovery and no live entry.
- Keep controls for ordinary disconnect survival, first discard warning even with
  a throwing logger, sandbox-only exclusion and legacy drain ownership. Avoid timing
  or reconnect-policy assertions.

### Marker failure acceptance split for step 5.3

Keep the original red evidence at `8ea3ac644` and the assertion history in
`packages/device/test/host-services.test.ts` (1973–2037 at that revision).
It starts a host with one operation signal, publishes through a separate
controller and inserts `held` with a bare `reserve`. When unlink, open and
rotation all fail, the observed fallback enters withdrawal once, stops the
fake process once and clears the pending tree. This is the counterexample.
The injected reservation gives no connection provenance. The original
one-stop expectation applies only to the fully attributed control below.
This supersedes any unconditional one-stop reading of the baseline plan.
Keep its stop point until the revised plan has separate approval.

For **both** disconnect and replacement, record the original authority before
discard or warning callbacks. On total invalidation failure require one fallback
for that cut, the initial discard warning and a final stopped or pending warning
in that order. Count both attempts even when either logger throws. Preserve
the failed marker unless independently replaced. The outer replacement must
still fail with `Host cleanup pending`. Count fallback entry separately from
physical withdrawal. Keep the successful disconnect rotation control with a
fresh marker, no warning, fallback or physical stop and unchanged pending work.

| Fixture | Required observation for the affected host |
| --- | --- |
| Complete attribution, successful exchange and verification | Admit real work through the original connection. Prove all affected attempts and users belong to that cut and exclude other use through completion. Require one withdrawal, one process stop and wait, exact stopped tree set, empty pending set and the stopped warning. |
| Same coverage, failed exchange without matching recovery evidence | Preserve the same withdrawal, fencing, stop and wait even on interruption. Require no invented stopped entry, the exact outstanding tree still pending and the pending warning. Separately exercise verified recovery under the signal and receipt rules above. |
| Missing coverage, including the original bare reservation | Require the pending warning and retain the exact original debt. No withdrawal even if the name, token, placement and process still match. |
| Mixed or changed coverage | Admit another connection's work on the same placement before the turn, including a repeat of the same tree ID. Also replace the generation or publish from a reentrant warning. Leave old unresolved work pending and preserve the new controller, marker, process, work and evidence. |

For each refused target compare the complete pending and stopped sets before
and after the fallback, accounting separately for independent admissions.
Require zero stopping transitions, withdrawal fences, exchanges, process stops,
receipt mutations and unsafe named or global verification by that fallback.
Preserve shared watches and exclude a clean handoff. Independently covered
targets still make progress. Check the same boundaries when another name
holds the queue open. Once a covered withdrawal starts, admission must exclude
new users through its final effects. A check after process stop is too late.

At `8ea3ac644`, `services/placements.ts` records unsent work for a fresh
`reserve(admission, true)`. A bare `reserve(tree)` does not set that flag.
Dispatch removes it before the first write.
Repeated pending IDs need no fresh reservation. Preserve the control with
three attempted envelopes for one tree across two generations. A failed
write witnesses an attempt only. Neither unsent state nor its absence,
a surviving marker or a matching tree ID establishes exclusive coverage.
If the implementation cannot supply positive provenance and exclusion,
keep the case pending and block acceptance of the successful branch.

## AGENTS.md rules touched

Device access and sandbox rules apply. Preserve local host consent, qualified placement
authority, network isolation and exact tree evidence. Device dependencies remain limited
to the existing SDK boundary. Use isolated unit fixtures with no sleeps or per-test
timeouts. This behavior change requires maintainer review before a separate plan.

- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.

### Amendment (2027-01-01, #2410)

Within one authorized withdrawal, fence all reserved trees first. Run up to four
independent stop exchanges at a time under the initiating signal, once per tree.
Collect every outcome before stopping the host process, retaining each missing
exact receipt as outstanding work. Queue ownership and grace periods are unchanged.
