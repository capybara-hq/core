# Personal storage multipart cancellation implementation plan

Follow the [approved boundaries and proposed implementation](../specs/2026-12-22-personal-storage-multipart-cancellation-design.md)
from `40ef6851f`. Stop after the design commit for independent review and
explicit implementation handoff. Each subsequent step starts with a failing
test or existing reproduction, records the failure, then makes the smallest
change and reruns the controls. Report each review SHA to the coordinator.
Keep production dispatch disabled until all authority checks are connected.

## 1. Freeze both failure windows

- [x] Run the baseline offline with
  `pnpm exec vitest run --project kernel-unit --maxWorkers=1 packages/kernel/test/extensions/isolated-object-store.test.ts`.
  Reproduce the two missing warnings for cancelled pending Creates and the
  ordinary fetch attempted on retirement with a known ID. Keep the real
  private-lease, alias-removal and live controls. Preserve Linux run
  `157014318710` as the known-ID service baseline.
- [x] Add gated tests through the real public adapter in
  `extensions/isolated/revision.ts`. Independently block the Create response
  and DELETE acknowledgement. Assert public failure, stopped input, no new
  steps and zero post-retirement ordinary calls before releasing either gate.
  Use injected clocks and deferred signals. No fixed sleeps or retries.

Baseline results on `f3dfbaa73` were 45 passing and three failing tests.
The new public DELETE gate exposed a fourth failure before the call boundary
was fixed. The first fix passed 50 tests. Review exposed two further failures
when only the codec or the generation stopped. Commit `14fbda815` passed
55 tests including exact failure mapping and normal completion. Exceptional
dispatch remains disabled.

## 2. Establish a durable fence

- [x] First demonstrate the missing schema and failed denial cases on real
  PG in an allocated window. Add only migration
  `packages/kernel/src/migrations/0309_personal_storage_cleanup.sql` for the
  platform policy, short-lived attempts, staged change facts, constraints,
  expiry index and deferred mutation triggers. Keep 0308 byte-identical. Leave unrelated migration
  numbering to integration. Update `kernel-schema.ts` and
  `erasure/org-catalog.ts` with ownership reasons and this branch's measured
  catalog fingerprint. No org data or object identity in the tables.
- [x] Implement a kernel policy store with transactional intent, consistent
  lock ordering, primary reads, epoch CAS, spent claims, expiry and bounded
  sweeping. Test rollback, disabled tombstones, generation changes, missing
  rows, stale approvals, overflow and failed commit acknowledgement.
- [x] In `extensions/revision-grants.ts` distinguish explicit whole revoke
  from key changes. Cover every grant writer, including replacement and
  restore. Test unmarked SQL updates, last-key withdrawal and independent
  alias denial after whole revoke. Ensure live-only rejection cannot roll
  back an authorized fence. Verify a stale actor cannot affect a new binding.
- [x] Test INSERT of a same-pin successor with the historical row unchanged,
  install pointer promotion and reversal, whole revoke plus reopen, key
  restoration and multiple writes in a single transaction. Assert that old
  attempts fail even when final values match. Check trigger rollback and
  empty staging after commit. Exercise approval before first install,
  exact initial promotion, pending withdrawal and mismatched first pin.
- [x] Run `pnpm check:migrations`, `pnpm check:applied-migrations --base 40ef6851f`,
  `pnpm check:org-filter`
  and the real `packages/kernel/test/db/kernel-schema-drift.test.ts` plus
  the `orgCatalogDrift` assertion in `deployment-profile.dual.test.ts`. Record migration head, measured fingerprint,
  row constraints and results from a clean database and an upgrade from
  the branch's 0308. Verify a second migration pass has no effects.

### Step 2 evidence

The initial upgrade test failed on a missing policy table. Without the
explicit whole-revoke intent, PG disabled the binding on whole withdrawal.
The first regression run also exposed a conflict with the existing grant
epoch on TRUNCATE. Cascades now stage one conservative credential change
per transaction and preserve the global bump.

The following one-worker run passed all 125 tests across six files.

```sh
CAPYBARA_TEST_WORKERS=1 pnpm exec vitest run --maxWorkers=1 \
  packages/kernel/test/db/kernel-schema-drift.test.ts \
  packages/kernel/test/extensions/{storage-cleanup.dual,deployment-profile.dual,revision-grants,deployment-config,deployment-config.dual}.test.ts
```

A fresh database, upgrade from 0308 and repeat migration all passed with
0309 as head. The measured erasure catalog fingerprint on this branch is
`41bad6127f665972899f6eeb67c0eff2`. The singleton guard rejected deletion
and bigint overflow. Two physical connections with opposite table order
verified blocking on the global row and immediate availability of policy
to the epoch holder. Both committed and advanced the global counter once
each. A late mutation after explicit settlement rolled back. Real grant
withdrawal, key-based denial and same-transaction restoration exercised
the database boundary. Testing full role propagation and public rejection
before the gated cleanup completes remains in steps 5 and 6.

## 3. Bind operator consent and local admission

- [ ] In `extensions/bootstrap-review.ts` demonstrate failure with an old
  preseed, mismatched policy or revoked epoch. Add the versioned clause to
  personal review display and batch calculation. Bind initial approval
  transactionally. Implement explicit
  epoch-bound reapproval in `apps/capybara/src/commands/bootstrap.ts`. Test private,
  public-only, custom and generic reviews, CLI stale confirmations and
  config replay across restarts. Document the operator procedure.
- [ ] Implement historical alias and policy-only withdrawal in the admin
  revoke API, inventory, permission DTOs and platform operation. Carry
  expectations through the service before live-only checks. Exercise session,
  token, platform operation, isolation helper and personal role callers.
  Preserve generic and browser-kill behavior. Check 200, audit, drain state,
  stale or duplicate 409, unauthorized denial, successor safety and rollback.
  Test omitted keys cannot accidentally revoke the grant for cleanup-only.
- [ ] Align `tools/release/src/bootstrap-preseed.ts`, the preseed check and
  personal launcher fixtures with the canonical default descriptor. Verify
  generated approval against effective Compose configuration, including
  `OBJECT_STORE` normalization. Preserve generic hashes and reject drift.
- [ ] Use actual startup secrets, keyring and deployment overlay. Test
  independent replica disagreements, version changes, shadowed writes,
  clear with and without rows, secret-only updates, rewrap, rotation then
  restoration in one and separate transactions, and rollback. Verify
  divergent startup commits the fence even though acquisition fails.
- [ ] Test and implement activation barriers for route, credential, policy
  and profile changes. Connect `deployment-profile.ts`, `host.ts`,
  `personal-storage.ts` and the isolated descriptor binder to issue only
  an opaque host capability. Verify exact serving instance and grant at
  Create. Cover staging, probes, wrong role, stale generation, general
  isolation with identical pin, forged data and a replacement replica.
  Ensure no handle crosses the SDK or child boundary.

## 4. Constrain transport and lifetime

- [ ] Test the real guarded path through `ctx/create-ctx.ts`,
  `net/pinned-client-pool.ts`, `isolated/s3-request-handler.ts` and
  `isolated/object-store-broker.ts` with in-memory dispatch. Implement
  exclusive Create response ownership and single-use abort through the
  same guarded route. Verify exact signed bucket, fully prefixed key and
  opaque ID. Reject duplicate IDs, oversized XML, redirects, method or path
  changes, stale DNS, expired credentials, proxy drift, disconnected peers,
  missing proof and exhausted capacity. Assert zero fallback or retry.
- [ ] Verify exclusive HTTP/1.1 idle settings with an injected clock beyond
  four seconds and through a 60-second upload. Confirm the ordinary pool
  remains unchanged. Test shorter peer timeout and forced EOF after ID.
  Complete one healthy upload despite socket loss. Cancel another after
  loss and require no new connection, no DELETE and one uncertain outcome.
- [ ] In `revision.ts` separate synchronous sealing from tracked owner
  completion. Cover simultaneous cancel, ctx retirement and revision loss
  before ID delivery and during a blocked part. Test repeated close, pending
  completion, late callbacks, GET release and ordinary pool shutdown. Keep
  the generic constructor unprivileged. Verify one sanitized unconfirmed
  warning for each uncertain outcome and none after confirmed cleanup.
- [ ] Wire role shutdown and lease loss. With fake clocks spend 4.9 seconds
  on the response while renewing the profile and refreshing primary proofs.
  Allow at most 0.1 seconds for everything remaining. Separately expire the
  four-second watchdog without renewal and stall a policy check past 100 ms.
  Require immediate stop in each case and no revival by late results.
  Include PG stalls, suspended senders, profile expiry, early shutdown,
  repeated cancellation, and owner saturation. Require bounded memory,
  released charges and no early clean profile release on failed drain.

## 5. Prove cross-replica behavior on PG

- [ ] Coordinate exclusive PG/Valkey access first. Add a dedicated dual test
  alongside `packages/kernel/test/extensions/deployment-profile.dual.test.ts`
  and register it in `packages/kernel/test/container-tests.json`. Run with
  one worker and separate replica connections. Use commit and wire gates.
- [ ] Gate real transactions at install, grant, profile, lease and policy.
  Interleave acquire and renewal with bootstrap restore and promotion,
  opposite input orders for overlapping batches, and claim versus revoke,
  config clear and profile switch. Check sorted prelocks, zero deadlocks,
  no lock upgrades, stale-plan rejection and post-wait identity. Exercise
  zero-restore and restore paths with a just-opened generation.
  Race a personal grant reopen against a revoke carrying the old inventory
  generation in both commit orders. Prove the stale request cannot revoke
  the successor, including when it waits on the install lock, and verify
  the surviving grant, cleanup epoch and committed audit rows.
- [ ] Test the stage 4 order with two independent PG connections. Use
  disjoint rows so only the global epoch and cleanup policy contend.
  A changes a storage grant then a monitored catalog row. B changes a
  different monitored catalog row first, then a different storage grant.
  Run explicit versus deferred settlement, swap roles, then run both
  deferred. Keep migrations 0234 and 0235 unchanged.
- [ ] After both write sets are complete, gate B with the global row held
  before policy acquisition (in the test only, fire the queued
  `grant_epoch` constraints at this final boundary). Run A's explicit
  flush followed by commit, or commit directly for the deferred path.
  Use `pg_blocking_pids` from B to establish that A waits for B.
  Verify B can lock policy with `FOR UPDATE NOWAIT` and commit, releasing A.
  With reversed order A already holds policy while waiting for the global
  row, so B fails immediately. Bound the wait for blocking evidence. Repeat with
  the natural deferred queue and both commit orders. Assert no deadlock,
  timeout or retry, two committed global bumps for two qualifying writers,
  invalidated old reservations and empty staging. Roll back one writer
  separately and require only the survivor's bump and policy effects.
- [ ] Let A reserve and B withdraw the whole revision alone. In both timing
  windows verify ordinary shutdown before release and exactly one matched
  abort under the surviving policy. Repeat with B withdrawing the alias
  before, concurrently with and after whole revoke, including same-transaction
  denial and A→B→A restoration. Require epoch invalidation and zero claims
  following denial. Delay or drop notifications and stall the primary.
- [ ] Pause A on either side of the claim commit. If withdrawal commits
  first, require zero claims and zero wire sends.
  If claim commits first, test observed loss suppressing handoff and delayed
  notice allowing at most one late arrival. Require bounded cancellation,
  distinct commit, handoff and wire counts, and truthful drain state.
  Repeat after A dies and B restarts. Prove no replay.
  Capture red and green commands, replica roles, ordered commits, epoch
  deltas, claim and wire counts, terminal reason and expiry evidence without
  logging secrets, object keys or upload IDs.

## 6. Verify the integrated behavior

For `capybara.isolation.storage` events with `action = "multipartCleanup"`,
correlate by role-local `uploadSeq`. Capture `cancel.atMs` at the first
cancellation trigger, before input cancellation or public rejection, and
reuse it as `terminal.cancelledAtMs`. On the terminal event require top-level
`createDispatched` from actual guarded Create handoff and `httpStatus` from
the DELETE response alone. Accept only integer 100 through 599 or zero
for unavailable status. Require 204 with acknowledgement for SeaweedFS.
A lost socket needs independent disconnect evidence, zero DELETEs, zero
status and reason `connection_lost`. Reject missing or malformed fields.

- [ ] Rerun the offline controls, bootstrap review, CLI and deployment
  profile tests, schema drift, migration and preseed checks, typecheck,
  lint and relevant package changesets. Coordinate every container window.
- [ ] Build on integration `49803142e` in the coordinated Linux window.
  Preserve per-request and response checks in `packages/testing/test/storage-gateway.ts`
  and `personal-storage.container.test.ts`. Capture the incoming Create
  `req.socket` object and require strict reference equality on the paired
  DELETE. Keep separate counters for new connections, wrong-socket attempts,
  wire requests, response failures and acknowledgements. Isolate other
  traffic including GET, parts and operator probes. A failed extra connection
  is still an attempted reconnect. Instrument the guarded connector as well
  as gateway accepts to catch failures before HTTP.
- [ ] Set the positive HTTPS gateway's `server.keepAliveTimeout = 70_000`
  before accepting sockets. Strip upstream hop-by-hop `Connection` and
  `Keep-Alive` headers on the test response. Assert at the actual downstream
  client that Create returns a persistent HTTP/1.1 connection and a parsed
  `Keep-Alive: timeout=70` or longer. Fail on missing, malformed, shorter
  or closing responses even when the client idle limit is 70 seconds.
  Verify socket identity again after the idle interval. Keep the shorter
  peer and forced-close negative controls separate.
- [ ] Use independent deployments or two independently keyed uploads under
  one revocation. For known ID require `beginMultipart` success before revoke.
  For pending ID hold the successful upstream Create response before ID
  delivery. In both cases withhold DELETE acknowledgement independently.
  Before opening the relevant gates assert failed caller, cancelled input,
  denied new work and released GET. Release the pending response within
  budget, verify one matching same-socket DELETE per upload, then release
  acknowledgements and require confirmed success, zero cleanup failures,
  zero active uploads and no committed object. Keep the positive peer alive
  beyond the ordinary four-second idle default. Separately force the peer
  closed and verify the no-reconnect and healthy-upload controls in step 4.
- [ ] Record monotonic timestamps per operation in the owning role for
  revoke command entry, first observed cancellation, public rejection and
  cleanup terminal state. Report revoke-to-rejection separately from first
  cancellation-to-terminal. Require rejection before blocked I/O resolves
  and terminal elapsed time at most 5000 ms, including policy waits.
  Distinguish wire acknowledgement from owner completion. A ten-second
  post-exit observation can detect residue or duplicates but cannot prove
  the cleanup budget. Do not subtract clocks from different processes.
- [ ] Report the exact SHA, commands, run ID, sanitized counts, failure
  cases and any missing evidence. Return the resource window and wait for
  independent review. No production rollout is part of this plan.

## Follow-up experiment on fb820e3e0

Run the six private-route controls with one worker and temporary PG and Valkey.

```sh
CAPYBARA_TEST_WORKERS=1 pnpm exec vitest run --project kernel-integration --maxWorkers=1 packages/kernel/test/extensions/personal-storage-bootstrap.test.ts -t 'proof-'
```

Two owners share a role, lease and subscription. Each uses its own loopback TLS
socket. One Create has returned its ID and the other response is gated. After a
second PG client commits whole-grant revocation and the role observes a change,
the test cancels both owners together and opens the response gate. This isolates
proof handling from host propagation. The gateway answers DELETE immediately.
The single-wait controls permit the known DELETE to finish first. They do not
model a gateway withholding that reply until both requests arrive.

One instrumented local sample follows. Times are rounded milliseconds since
cancellation, in known / pending order. They describe one schedule and are
never test thresholds. A check return means the real PG call succeeded, even
if the test held delivery to the guard.

| Control | Observed evidence | Outcome |
| --- | --- | --- |
| Normal | Credential checks succeeded at 8 / 18 | Two signed same-socket DELETEs, both 204 |
| Config lock, both | First reads returned at 3 / 4. Periodic reads started at 49 / 50. Credential checks succeeded only after unlock at 120 / 114 | Both IDs bound, both route_refused at 107 / 107 |
| Config lock, pending | Pending first read returned at 10. Refresh started at 50. Credential check succeeded after unlock at 108 | Known 204, pending route_refused at 101 |
| Install lock before cancellation | Neither first proof returned before settlement | Known route_refused, pending id_unavailable at 106 / 106 |
| Held result delivery | Pending credentials succeeded at 20 and the periodic read returned at 52. Both results stayed behind a test gate | Known 204, pending route_refused at 101 |
| Independent withdrawal | Disabled policy committed before pending credential validation. Validation rejected at 19 | Known 204, pending denied without a claim |

Every unsent case checks zero claim calls and zero DELETEs on that socket.
All owners must confirm release and drain. The delivery control demonstrates
late consumption of successful work. It does not measure CPU starvation.
For the lock controls, the third PG session holds only a transaction advisory
lock and rolls back after both terminals. PG blocking edges show the credential
transaction waiting for configuration while holding the exclusive install lock.
The shared periodic readers queue behind it. The guard dates each 100 ms proof
from its start and schedules refresh near halfway. A delayed refresh can exhaust
that proof long before the five-second ceiling. No claim wait is needed.

The symptoms overlap jobs 157444975931, 157492465370, 157519392535 and
157535989492. None of these experiments identifies a CI blocker. In particular,
a gateway waiting for both DELETEs can hold a successful upstream reply past
settlement when the other request never arrives.

### Proposed next step for review

First record bounded per-upload phase counts and relative start, return and
guard-consumption times for proof, credential check and claim. Separate a
confirmed denial from an outstanding call at expiry. Correlate with test-only
PG blocking edges by lock class and with gateway reply gates on their own clock.
Exclude IDs, query text, addresses, credentials and raw errors.

If configuration contention is confirmed, evaluate shared install advisory
**and** install row locks for an existing reservation's credential recheck.
Keep the install-before-config order, exact authority and credential checks,
and serialized policy settlement. Audit concurrent writers and divergence
invalidation before changing lock modes. Avoid in-place lock upgrades.
Require the periodic read to progress under controlled config contention,
then release the config lock while authority is still valid and prove one
claim and one signed DELETE. Repeat with withdrawal, stale generation, lease
loss and delayed delivery and require zero sends. Keep the existing 100 ms
proof and claim limits, five-second total, original socket and no retries.

### Linux-only phase trace proposal R1 (pending review)

This is a test design only. Keep the existing Linux acceptance unmodified as
the authority. Run a traced copy with no injection and separate fault controls
in fresh deployments. A control can demonstrate a failure signature. It cannot
substitute for a passing acceptance run or identify the cause of a past job.

#### Entry point and clock

Only the Linux personal-storage role command in
`packages/testing/test/personal-storage/containers.ts` would load a test
preload before `role.mjs` imports the kernel. Match the exact in-memory
compiled modules and unique audited statement anchors or refuse the diagnostic
run. No persistent image edits, production flags, extension hooks, extra
authority or listeners. The passive probe must add no await, replacement
promise, logging or PG call on the observed path. Only the separate controls
below may gate an operation. Keep all locks, proofs, budgets and retries as
shipped.

Bind the owner, guard and reservation in weak maps in the test role. Resolve
upload sequences internally to fixed slots A (known, pending) and B (lost).
Reuse the exact `at` captured by `MultipartOwner.cancel()` before
`guard.cancel()`. That value is published later as cancel and passed to
cleanup. Buffer the first synchronous events until this origin is available.
Never start a second clock on notification, polling or receipt of the cancel
event. Cross-check against terminal cancelledAtMs. Missing or inconsistent
origins mean incomplete evidence. Use integer milliseconds from this origin
on the role's monotonic clock, rounded only for export. Retain pre-cancel
Create facts separately. Keep gateway durations relative to its own gate
start and correlate by slot, never by subtracting clocks across processes.

#### Fixed record and retention for the entire five seconds

Use a fixed object per slot, with no append-only event list. The following
closed vocabularies and bounded counters define the projection.

- Phases are `initial | refresh | revalidate | claim | handoff | reply |
  settle | reservation_finish | guard_finish | terminal`. Initial is the
  first cleanup check. Classify subsequent checks by
  `periodic | notification | revision_retry | read` at the actual initiating
  call site. Revalidate here means DELETE credentials only.
- Each phase retains a first and most recent round, including an in-flight
  round. Keep the last completed refresh separately. A round has fixed
  optional offsets for `due | start | bodyOk | committed | returned |
  consumed | accepted | failed` and outcome
  `pending | ok | denied | error | uncertain | invalidated`. Record only
  applicable fields. Count starts, body successes, confirmed commits,
  successful returns, consumptions, acceptances, denials, errors, uncertain
  results and invalidations per phase. Rolling out an intermediate round
  preserves its counts. A late callback updates only its matching round or
  aggregate counters, never the latest unrelated round.
- Freeze the first failure or expiry with its phase, offset, reason
  `denied | error | invalidated | subscription_lost | proof_expired |
  claim_stale | budget_expired | socket_lost` and per-phase state
  `not_started | pending | returned_unconsumed | consumed | accepted |
  denied | error | uncertain`. Keep that snapshot, the separate settle-entry
  snapshot and terminal outside rolling data. Late completions cannot turn
  pending-at-expiry into an earlier refusal. A lost commit acknowledgement
  stays uncertain unless independent evidence establishes its outcome.
- Count wait samples per fixed class, plus contiguous runs, first and last
  observed offsets and maximum observed run span. Merge adjacent equal
  samples for the same phase and round. A gap or failed sample ends the run.
  Record observations only, never infer continuous blocking between samples.
  Preserve first and latest run plus the class seen at first failure.
- Accept only safe integer offsets in 0..240000 and counters in 0..65535.
  Saturation sets an incomplete flag. Never truncate normal five-second
  coverage. Exercise at least 101 refresh rounds and 501 sample ticks in a
  synthetic reducer test, including alternating classes, late callbacks and a
  failure near the end. Assert exact totals, retained first and latest rounds,
  immutable snapshots and a bounded serialized size. Also exercise a real
  single-send control through the whole deadline below. Check that flipping
  either release flag, dropping a removal, replacing a false local drain
  with true or changing PG pending to unknown each fails its own assertion
  without hiding the other observations.

#### Observation boundaries

Record scheduled refresh due time from the actual scheduled delay and start
from callback entry. A gap measures scheduling delay without identifying its
cause. Mark PG body success inside the transactional method. For verify,
capture and release, mark commit only on successful resolution of the owning
`requires_new` transaction, never at a nested mandatory method's return.
Record the enclosing reservation's result separately, including checks made
after the transaction. A successful capture transaction can still return a
negative decision. Record denial only at a specific failed authority,
credential or policy predicate. A generic fence error is insufficient.

Record consumption in the existing continuation after the guard's await,
including its rejection branch. Distinguish abort winning the race from a
negative result. Record acceptance after the corresponding freshness,
revision and local checks. Preserve the actual initial or rolling proof
expiry branch separately from overall budget expiry. The claim's local
100 ms horizon is checked **only after its await returns**. Record
`claim_stale` only at that check, separately from a changed revision.
There is no 100 ms claim timer. If a proof aborts a waiting claim, freeze
the pending claim and separately count any later commit or error.

Record handoff immediately after the original DELETE `req.end()` returns,
then gateway receipt, matched original socket, upstream status and reply
gate release independently. Observe transport reply arrival and the owner's
actual abort result consumption separately. Submission cannot prove receipt.

Freeze all phase states at the first instruction of `CleanupGuard.settle()`,
before it clears proof state or starts release I/O. Record
`reservation.finish()` entry and return only if called, plus release commit
evidence separately. An exhausted budget can skip it. Record
`guard.finish(clean)` at owner removal even on failed settlement. Record
terminal only at the existing owner publication. Settlement, local removal
and wire acknowledgement are independent facts.

#### Lock sampling

Use a separate test connection under the same existing PG role. Keep at most
one outstanding query, no faster than once per 10 ms, with a bounded query
timeout and independent disconnect. Stop at the last active slot's terminal
or its original deadline, whichever comes first. Expire each slot separately.
Collect only while the phase owns the checked-out client. Verify the same
checkout at both ends of the query. A pool wait has no assigned backend.
Sample `pg_locks` and `pg_blocking_pids` together in one statement. Classify
`none_seen | install_shared | install_exclusive | config | row |
transaction | other | unavailable`. A transaction wait cannot name a row.

Emit only one additional closed chain field
`not_observed | config_blocks_install_reader | unavailable`. Require all
of the following in **one sample** for the positive value.

1. The tracked proof reader queues an ungranted advisory ShareLock on the
   exact installation resource. Its blocker list contains the middle session.
2. That same middle session belongs to a tracked credential recheck, holds
   a granted ExclusiveLock on that installation resource and queues an
   ungranted ExclusiveLock on the exact configuration resource.
3. A distinct session in the middle session's blocker list holds a granted
   conflicting lock on that configuration resource. Match database, lock
   type and full advisory key including its namespace on both joins.

Reject ambiguous attribution, changed checkouts, different middle sessions,
wrong modes, soft queue edges without a holder and joins across samples.
Do not export the graph or backend identifiers. No sample establishes what
happened between polls.

#### Role protocol and safe failure projection

- In `observations.ts`, keep the normal `RoleEvidence` and `readReport`
  contract. Define a separate strict trace parser shared by role and harness.
  Reject unknown keys at every depth, unexpected role slots, missing required
  fields, arbitrary labels, inconsistent order or totals, non-finite numbers
  and offsets or counts outside the bounds. Validate snapshots against their
  own capture point, allowing later completions. Require terminal or an
  explicit incomplete status. Never coerce malformed values to success.
- In `diagnostics.ts` define a strict discriminated reply envelope with
  either validated trace data or one fixed failure category
  `missing | malformed | exited | timeout | sampler_lost | sampler_timeout |
  incomplete`. Validate before writing in `role.mjs` and reparse untrusted
  replies in `containers.ts` before use. Bound the dedicated reply to 64 KiB
  per role and test the largest valid shape. Reject oversize, malformed JSON,
  duplicate replies and mismatched command or role. Never echo input.
- Ordinary `multipart` polls carry no trace. In `acceptance.ts`, retain
  existing gate and before-release snapshots without additional round trips.
  Fetch one final trace per role on the serialized command channel after
  releasing gates, including failure paths, outside timed acceptance. Use a
  bounded command timeout. On exit, EOF, timeout or a bad frame, stop using
  that channel, discard late frames and keep other role, wire and residue
  evidence. Never wait for a diagnostic read before releasing a lock.
  On sampler loss or timeout stop polling, mark waits unavailable, preserve
  validated independent phase data and mark the trace incomplete.
- In `failure.ts`, project validated scalars again into fixed role slots,
  alongside the existing gate, wire and residue projection. Copy no arbitrary
  object or exception. In `acceptance.ts` collect diagnostic failures
  separately, preserving the first original failing stage and all existing
  failure categories. Missing or invalid evidence fails the diagnostic run.
  Never erase a failed acceptance, infer zero sends from missing data or log
  values from rejected payloads. Exclude IDs, keys, URLs, clock origins,
  credentials, query text, driver errors and stacks throughout.
- Exercise both parser boundaries and the final error text with extra fields,
  injected secret sentinels, missing replies, role exit, sampler disconnect
  and timeouts. Check that broken sampling cannot produce a positive chain.

#### Acceptance and independent fault controls

Run the existing positive flow first. No injection, no trace dependency and
no change to its clock. A traced clean copy must show the same result. Before
`driveReplies`, `check pending Create` requires the pending response to be
held and neither terminal present. Deliver the ID, wait for both upstream
DELETE responses, verify the wire and blocked owners, release known, confirm
known alone and then release pending. Both original sockets must deliver one
signed DELETE and both owners must consume 204 and confirm release.

Run each fault below separately with test-only latches. Use the same stage
names and save the original acceptance failure before evaluating the control.
Never count a timeout alone as a successful injection. Require proof of the
specified intermediate state. An unintended earlier failure, missed barrier
or watchdog release makes the control inconclusive and fails that control.
The original run stays red if any original predicate failed.

| Run | First expected original failure | DELETEs known / pending | Active uploads known / pending before disposal |
| --- | --- | --- | --- |
| Clean, traced or untraced | None | 1 / 1 | 0 / 0 |
| Initial proof blocked, early failure | check pending Create | 0 / 0 | 1 / 1 |
| Both credential checks blocked | wait for both DELETE replies | 0 / 0 | 1 / 1 |
| Pending result delivery held | wait for both DELETE replies | 1 / 0 | 0 / 1 |
| Independent withdrawal | wait for both DELETE replies | 0 / 0 | 1 / 1 |

The second matrix is mandatory for the traced copy and each fault control.
Read each slot as `terminal.reason / releaseConfirmed`. Require exactly one
terminal per cancelled owner. No Complete is in flight. Preserve the
pre-release outcome separately because a failed release overrides it with
`release_unconfirmed`. A matching wire count or S3 inspection cannot satisfy
a terminal, removal or drain assertion.

| Run | A known | A pending | A owners removed known / pending | A local drain | PG drain through original epoch |
| --- | --- | --- | --- | --- | --- |
| Clean traced copy | `abort_acknowledged / true` | `abort_acknowledged / true` | yes / yes | true | `drained` |
| Initial proof blocked | `route_refused / true` | `id_unavailable / true` | yes / yes | true | `drained` |
| Both credential checks blocked | `route_refused / true` | `route_refused / true` | yes / yes | true | `drained` |
| Pending result delivery held through known expiry | `release_unconfirmed / false` | `route_refused / true` | yes / yes | false | `pending` with known attempt retained |
| Independent withdrawal | `route_refused / true` or evidenced `connection_lost / true` | `route_refused / true` or evidenced `connection_lost / true` | yes / yes | true | `drained` |

For every traced row B lost must report `connection_lost / true`, bound ID,
no claim or handoff, no acknowledgement and status zero. Require its owner
removed, its attempt absent and B local drain true. PG drain is shared across
replicas. Do not report B as independently PG-drained while A has debt.

- Clean A requires bound IDs, claims, handoffs, role acknowledgement and
  status 204 on both sides. Every unsent A side requires no claim, handoff
  or acknowledgement and role status zero. Only the early pending side
  lacks an ID. Require all confirmed releases to have completed settlement
  and no matching attempt left. Unexpected release failure on either side
  fails that control even if a late commit eventually clears the attempt.
- For the initial block require both first proofs outstanding at expiry.
  For the double credential block require both IDs already bound, both
  rechecks outstanding, first proofs accepted and refreshes blocked by
  the observed chain. Neither result permits a settlement failure or an
  unrelated disconnect as a substitute for the proof expiry.
- For withdrawal require both IDs bound and the committed, exact withdrawal.
  Per side require a real negative decision. Allow `connection_lost` only
  when the withdrawal invalidation wins the race and the exchange records
  loss before outcome selection. Require the outstanding credential call's
  negative result separately, even if late. An unrelated socket drop, mere
  notification, unobserved result or timer expiry fails this control.
- For the held reply require known bound, claimed and handed off on its
  original socket. The upstream 204 stays behind the gate. The role must
  have `acknowledged=false` and `httpStatus=0`. Require observed overall
  budget expiry, pre-release `deadline_expired`, no remaining settlement
  budget, skipped reservation finish and unclean guard removal. This is the
  sole expected unconfirmed release. A role-confirmed 204, an earlier proof
  lapse or a different settlement error fails the full-budget control.
  Pending must have both successful PG results at settle entry without
  consuming them in time. These signatures target the distinct first and
  repeat observations in jobs 157519392535 and 157535989492. They do not
  establish the historical lock, owner removal or PG drain results.

Measure removal by observing the exact guard leave its owner's active set
once, with the actual clean flag, before terminal. Require zero remaining
owners per role after all controlled uploads finish. Record the real boolean
from `CleanupOwners.drain` via `drainStorage` once per role during teardown
of each isolated traced deployment, after releasing injections and gates,
observing all terminals and completing acceptance checks, before fetching
the single final trace and destroying the role. Never initiate drain as a
poll or to force a terminal. An empty set can still return false because
unclean removal is sticky. Preserve a false result and leave profile release
to the existing lifecycle rules. If teardown already initiated drain, observe
that same result. Do not call it again to replace the evidence.

In the same final evidence pass, use a fresh primary read after settlement
and before disposal or any new reservation. Check each original attempt's
presence internally and call `StorageCleanupPolicy.drain` with the original
reservation epoch even after withdrawal. Export only per-slot presence
booleans and the actual aggregate `drained | pending | unknown`. A remaining
row through that epoch counts even after expiry. A sweep watermark covering
the epoch takes precedence and yields `unknown`. Preserve observed unknown
or unexpected pending as independent failures against the matrix. Never
equate unknown with drained, synthesize a sweep, delete debt or infer PG
state from operator cleanup. If a later observation exists, keep it separate
from the first result.

Extend both strict parsers and the final projection with these bounded
fields. Collect `terminal | release | removal | local_drain | pg_attempt |
pg_drain` mismatches independently by applicable slot, role or deployment
alongside gate, wire and residue failures. Preserve actual false values and
unexpected outcomes, including a late confirmed PG commit after a failed
release. A missing terminal, role exit, failed read or timeout makes the
affected evidence unavailable and fails the control. Continue collecting
the other dimensions without waiting indefinitely or inferring success.

For every row require zero completed objects on these keys. B's disconnected
lost socket must send zero DELETEs and leave one matched active upload.
Keep B's healthy upload and released GET checks separate. Require one matched
upstream 204 per sent DELETE, original socket identity, no new connections
and zero claims on unsent sides. Verify active uploads against gateway
receipts with operator inspection before disposal. Never derive residue
from request counts.

1. **Initial proof.** In the isolated control pause both initial reads and
   known's DELETE revalidation before they acquire authority locks. After
   whole revocation commits, take the installation advisory lock exclusively
   on a dedicated session and open the latches. Verify two blocked shared
   readers. Keep the pending Create response gated. Roll back immediately
   upon observing both proof expiries at the guard, before waiting for any
   terminal. Only after rollback let the driver take its pre-delivery report
   once early settlement is visible. Require known bound and pending unbound.
   This deliberately tests the early stage. If a real run already passed
   that checkpoint before expiry, retain its actual later stage.
2. **Both credentials.** Hold A's DELETE revalidations before capture, with
   no open transaction in either latch. Pass the pre-delivery checkpoint and
   open the Create gate. After both initial reads succeed and both IDs bind,
   acquire the configuration advisory lock exclusively on a separate session.
   Release both captures and require the shared-reader chain above. Roll back
   on both observed proof expiries, independently of settlement. Verify no
   claim even if the credentials later validate.
3. **One missing send with the other reply held for the full budget.**
   Leave known and all its refreshes untouched. After ID delivery, withhold
   pending's successful revalidation and first successful refresh after their
   outer transactions resolve but before the guard receives the results.
   Use no PG lock. Release both result latches at pending's settle entry,
   after freezing both successes. Require zero pending handoffs. Keep the
   original gateway double gate. Known's upstream 204 must stay held while
   the other DELETE never arrives. Verify successful ongoing refreshes until
   known exhausts its five-second budget, no premature acknowledgement and
   no second send. Check the actual expiry and settlement evidence even if
   the final reason is `release_unconfirmed`. Record the upstream 204
   separately from the owner's unconfirmed result. The original gate timeout
   releases the held reply in cleanup. The later observation window must
   supply no additional authority.
4. **Independent denial.** Arm both DELETE latches before revocation so
   known cannot claim while pending still awaits its ID. Pause each call
   immediately before capture. After both initial proofs, ID binding and
   both latch arrivals, use a separate authorized test client to withdraw
   the exact current cleanup binding through
   the existing reviewed withdrawal path after whole revocation. Verify
   committed disabled state and open the calls immediately on commit. Require
   a real negative predicate and no claims. Record any notification winning
   the guard race independently. Do not manufacture a denial from the
   notification or run a new check on behalf of an aborted owner.

Arm a bounded independent watchdog before every injection. For lock controls
use a test controller inside the role with a dedicated holder and local
guard-expiry signals independent of the serialized role command queue.
Use a 500 ms injection watchdog and a one-second idle transaction backstop
for the two lock controls. Neither changes the owner's deadline. Keep the
original double gate on its own deadline even after result latches open.
Release on the stated signal or earlier on failure, disconnect or watchdog.
Never wait for terminal, drain, a blocked query or trace retrieval to unlock.
In nested finally blocks independently open all injected latches, roll back
and close holders, release gateway gates, stop and disconnect sampling, and
collect available evidence before operator disposal. Give each action its
own bound so an exception cannot skip the next action. Preserve the original
failure and report cleanup failures by fixed categories. The existing
operator disposes only lost. In the isolated controls also abort only exact
matched test-owned known and pending residues through the operator, outside
wire counters. Re-list all three and require zero active uploads and objects.
On ambiguous ownership or failed inspection do not guess an ID. Fail the
control and tear down its isolated resources.

### Appendix: Local DELETE destruction after a consumed credential denial

**Status.** Proposed test-only follow-up to `328161322`. Review this contract
before implementing it. Keep the ordinary acceptance, passive copy, four
controls, their exit statuses and all shipped authorization checks unchanged.
Keep the original failing withdrawal replay as a regression. A separate
explicit diagnostic selection may evaluate the additional explanation below
on the same observations. Never retry a failed run to select a cause.

#### Scope and motivation

In the single-worker PG and loopback TLS replay of `a6bf2ef44`, both owners
consumed a failed credential recheck. In each DELETE submission catch the
socket changed from live to destroyed during `req.destroy()`. The outcome
getter observed destruction before the socket close callback. Both
notification refreshes returned denials after the terminals, without guard
consumption. The original withdrawal evaluation correctly lacked its
notification witness and stayed red. This replay used a direct permissions
service call, explicit owner cancellation and a local upstream substitute.
It establishes neither the reason for any historical Linux failure nor an
effect of the probe on CI timing.

Record two independent verdicts. Preserve the entire original report,
including its first failure, incomplete flags and failed categories. Preserve
the existing direct `route_refused` case. For a `connection_lost` outcome:

- The existing notification path still requires confirmation of the exact
  withdrawal, the first denial by the matching notification refresh while
  revalidation is outstanding, and consumption of that same denial before
  the first disconnect. Keep its frozen round, credential denial and every
  original ordering check. A notification arriving or a refresh starting
  supplies no consumption evidence.
- The proposed local path requires the entire chain below for **each**
  affected slot. The first failed predicate must be its DELETE credential
  revalidation. A consumed refresh denial cannot fill any link. Keep the
  local witness separate from `withdrawalLost`, `withdrawalDisconnect` and
  `withdrawalConsumedAtDisconnect`. Never set or repair those fields from
  the local path. A missing notification witness remains missing.

Classify each side independently. Report a mixed run as mixed with separate
slot verdicts. Require two complete local witnesses for the paired local
positive control. Do not accept a union of partial histories or convert an
original red result to green. Any unrelated incomplete evidence fails the
new control too. Track completeness of the common observations separately
from the original notification-specific failure so no generic incomplete
flag needs to be cleared or ignored.

#### Identity and observation boundaries

Use the same isolated A and B deployment, latches, watchdogs and explicit
test-only preload as the withdrawal control. Bind references in role-local
weak maps at construction and the existing reserved event. Link the exact
`MultipartOwner`, its guard and reservation, the reserved wrapper, underlying
exchange, original Create TLS socket and bound upload. Bind the single
DELETE request and its submit closure at construction and socket assignment.
Require the existing original destination, bucket, full key and upload
identity checks, `req.reusedSocket`, and reference equality of assigned,
request, captured and exchange sockets. Keep the slot association immutable.
A label, matching ID text, peer port or common error class cannot establish
identity.

Carry a private operation token through the existing asynchronous observation
scope for this exact guard's DELETE `before` invocation, its original
revalidation promise and credential capture transaction. Record the actual
exception object at the rejecting predicate, its propagation through the
original promise, the guard's rejection continuation and the matching
`submit().catch(error)`. Require reference equality at every boundary. Use
the original throw and rethrow the original object unchanged. Reject
substituted, wrapped, duplicated or uncorrelated errors. Exclude admin,
sampler, Create, refresh, claim, release and other owners' work from this
scope. Do not add an await, replace a promise, reissue a check, manufacture
an exception or call a side-effecting getter to obtain evidence.

#### Required local sequence

Use callback order and unrounded monotonic samples in the same role. Give
each event a strictly increasing local ordinal, even for equal clock
readings. Reject a clock regression. Anchor durations to the existing
owner cancel timestamp. Pre-cancel facts retain their own order. Check the
following sequence online and freeze each transition at its call site.

1. **Exact withdrawal.** Retain the reviewed inventory and the original
   epoch from each reservation. Require the successful whole revoke, both
   accepted initial proofs, bound IDs and both unsent DELETE calls paused
   before credential capture. Use a separate authorized client and the
   existing cleanup-only CAS for the matching deployment, revision, grant
   generation, profile generation, alias, whole state and original epoch.
   Require the outer transaction's commit acknowledgment and successful
   fenced receipt for the next epoch before opening either latch. Record
   the confirmation synchronously before release. Verify the committed
   disabled binding and original withdrawal epoch on the primary. Reject
   rollback, lost acknowledgment, stale binding or intervening change.
   A later read may veto the result but cannot backdate confirmation.
2. **Predicate and consumption.** After release require the original
   credential transaction to observe that precise withdrawal fence under
   its existing locks. At the `checkReplica` comparison in
   `storage-cleanup-consent.ts`, require the matching original tuple and
   disabled successor, cause `withdrawal`, matching `withdrawn_epoch`,
   unchanged credential generation and the expected epoch mismatch.
   Distinguish this predicate from missing rows, credential or configuration
   drift, profile or grant mismatch, policy or signing errors, transaction
   errors and local closure. Record the first denial and then the actual
   guard consumption of its rejection through `untilAborted`. Require the
   guard still active and the same rejection reaching the DELETE submit
   catch. A pending, discarded or late result is insufficient.
3. **Live guard and request.** At consumption, catch entry, immediately
   before and after destruction, and at first loss and outcome selection,
   check the same live owner, guard, reservation and exchange. Require no
   prior abort, owner release, settlement, invalidated proof round,
   subscription or lease loss, independent fence, shutdown or expiry.
   Observe the existing proof horizon, remaining total and shorter stop
   limits, and socket idle deadline synchronously, including the existing
   wall-clock safeguards. All must remain positive. A delayed timer or
   `expired === false` alone proves nothing. Record revision changes and
   in-flight notification work separately. A notification may have arrived
   without its result being consumed. It confers no freshness, cannot
   authorize a send and cannot excuse a failed validity check. Do not
   invoke `ready`, advance a revision or refresh any proof for the probe.
4. **Local destruction.** In `multipart-exchange.ts` observe the original
   DELETE submit catch immediately around its one existing `req.destroy()`.
   Require `submitted === false`, no headers or body sent, no `req.end()`,
   no claim or handoff and no earlier destroy attempt. Immediately before
   the call require a connected exchange and a live original TLS socket
   with `readable === true`, `writable === true`, `readableEnded === false`,
   `writableEnded === false`, `destroyed === false`, no pending socket
   error and no prior close. Only the TLS socket has a read-side check.
   For the DELETE `ClientRequest`, require `req.socket === socket` by
   reference, `req.writable === true`, `req.writableEnded === false`,
   `req.destroyed === false`, `req.headersSent === false`, no body write
   and no prior request error or close. Observe the synchronous
   destroy call on this very request and destruction of its assigned socket
   within that call. Reject another initiator or a reentrant destroy.
   On return require both destroyed, the same captured socket, no remote
   end or error, no intervening disconnect and no submission. A destroyed
   flag observed only later cannot establish the transition.
5. **First loss and selection.** Observe the original socket's end, error
   and close callbacks, request failure, idle timeout, guard abort,
   exchange close and every disconnect entry from before any candidate
   loss. In the owner's existing outcome expression in `multipart-owner.ts`,
   require the first transition to disconnected to be the `lost` getter
   calling `disconnect()` solely because that socket is destroyed. Require
   the exchange open and previously connected, idle deadline unexpired,
   no readable end, and no earlier end, error, close callback or other
   loss source. Bind the getter invocation and its return to this outcome
   evaluation. Earlier getters that returned false are ordinary checks.
   Reject any earlier getter, timer, abort or event that caused loss. Require immediate selection of `connection_lost` before
   release and settle. Record the later socket close and guard teardown
   separately. They cannot supply a missing first-loss witness.

Freeze the first competing cause and the local verdict before settlement.
Later socket events, refresh denials, guard consumption, terminal publication
or log inspection cannot repair a missing transition. A different first
failure, ambiguous callback origin, duplicate observation, absent hook or
unverifiable state fails closed. Retain the original notification path's
own independent freeze at disconnect.

#### Projection, controls and review

Keep one bounded record per fixed slot in the separate diagnostic envelope.
Use a discriminated local result of `credential_destroy`, `competing_cause`
or `incomplete`. Require the full sequence of fixed milestones
`confirmed`, `denied`, `consumed`, `catch`, `destroyEnter`, `socketDestroy`,
`destroyReturn`, `getterDisconnect`, `outcome` and `settle` for a positive.
Freeze eligibility at the first disconnect, confirm it only at the original
outcome, and check the subsequent settle boundary without rewriting either
snapshot. Export only closed enums, fixed milestone ordinals and rounded
relative milliseconds, and validated boolean checks for identity, freshness,
submission and liveness. Preserve
raw ordering privately until the verdict freezes. Reparse both role and
harness envelopes strictly, check ordinals and time order against the
existing first failure, settle and terminal snapshots, reject missing or
contradictory fields, and retain the 64 KiB limit and one final bounded
read per role. Avoid any event list, object reference, error text, stack,
identifier, key, URL, header, SQL, credential or absolute time in output.
A failed projection cannot substitute for a negative verdict.

Keep the first gate failure at `wait for both DELETE replies` and every
original wire, owner, drain and operator assertion. Both A sides require bound IDs, zero claim attempts,
zero handoffs, zero DELETEs or new connections, status zero, no acknowledgment,
one terminal, confirmed reservation finish and clean owner removal. Require
no matching PG attempts, successful local drains and `drained` through the
original epoch. Require zero objects and exactly one matched active upload
per A key before disposal. Keep B's lost socket, healthy upload and released
GET checks. Preserve independent evidence collection before disposal,
bounded finally cleanup of only exact test receipts, and the final empty
re-list. No new network permission, dispatch, retry or deadline is allowed.

After independent design review, add failing offline cases first. Exercise
same-tick order reversals, missing or late consumption, a lookalike error,
cross-slot and cross-round swaps, stale or rolled-back withdrawal, expired
proof with a delayed timer, abort, remote end or error first, wrong socket,
already destroyed request, unrelated or asynchronous destruction, prior
submission, idle loss, an earlier getter and late backfill. Retain the
original notification positives and negatives. Test strict projection,
redaction, mixed slots and failed cleanup independently. In a separately
scheduled single-worker PG and loopback TLS replay, record the original
red verdict alongside the new local verdict. Report actual coverage and
any inconclusive run for review before considering a separate Linux run.
