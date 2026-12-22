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

### Linux-only phase trace proposal (pending review)

Scope the probe to the Linux personal-storage test role command in
`packages/testing/test/personal-storage/containers.ts`. Load a test preload
before `role.mjs` imports the kernel. Instrument only the in-memory test role's
allowlisted compiled modules at audited statement boundaries. Verify unique
anchor matches and module identity before startup. Refuse a diagnostic run on
drift. Use no production flag, persistent image edit, new listener, extra
authority or change to the extension process. Arm only during the existing
held transfers. Keep the original acceptance predicates and deadlines.

Use a test-local weak map from owner to guard and reservation. Resolve the
existing sequence internally to the fixed label `known | pending | lost`.
Return just those slots in the existing test reply. Never export sequence,
operation, process or connection IDs. Use signed integer milliseconds from
each owner's first cancellation on the role's monotonic clock, retaining
pre-cancel observations as negative offsets. Preserve array order for ties.
Keep at most 256 events per slot plus a fixed first-settlement snapshot,
terminal and overflow flag. Treat overflow or missing attribution as incomplete.

Each event has only `phase`, `edge`, `ms` and optional `wait` from closed sets.
Reject extra fields. Never serialize arguments, SQL, identifiers, signing
material, network details, exception strings or stacks.

- Phase values are `initial`, `refresh`, `revalidate`, `claim`, `handoff`,
  `reply`, `finish` and `terminal`. Record the first post-cancel check as
  initial and every further check as refresh. Separate pre-cancel Create
  checks from DELETE by the method at the call site.
- Edge values are `due`, `start`, `ok`, `denied`, `error`, `consume`, `accepted`,
  `invalidated`, `proof_expired`, `claim_expired`, `budget_expired`,
  `pending_at_expiry`, `blocked`, `submitted`, `received` and `closed`.
  Observe PG call entry and actual completion inside the operation, including
  late completion after the abort race. Mark consume only in the original
  continuation after the await. Mark accepted after freshness and revision
  checks. Do not add an await or chain a replacement promise. Record a
  refresh's scheduled due offset and actual start separately (edge `due`
  carries the scheduled offset). A late callback alone cannot identify CPU load.
- Record denial only at a verified negative authority or credential decision.
  A generic fence exception, interrupted wait or uncertain commit cannot
  establish denial. At the guard's actual expiry branch freeze any outstanding
  phase as pending_at_expiry. Keep a returned but unconsumed success distinct
  from a pending PG result. Record invalidation separately on notification or
  subscription loss. At first finish entry freeze the last return and consumption
  state of each phase before release I/O. Late results cannot rewrite history.
- Record successful claim return separately from local DELETE submission
  immediately after request end returns. Record reply arrival and consumption
  separately. Match gateway receipt, socket equality, upstream response and
  gate release by fixed label on the gateway's own clock. Never infer wire
  receipt from a local call or subtract clocks across processes.
- For lock evidence, associate the active PG client with the current phase
  internally at checkout and clear it on release. Sample from a separate
  test connection with the existing database role and one outstanding sample
  at most every 10 ms during cleanup. Use PG blocking edges and ungranted
  locks. Emit only `install_shared | install_exclusive | config | row |
  transaction | other | unavailable` as wait classes. Require compatible
  lock keys and live checkout ownership across the sample. Attribute a
  config-to-install chain only with both edges in the same sample. Never
  infer row identity from a transaction wait. Missing samples prove nothing.
  Keep sampling off the request path and stop at terminal or the original
  deadline, whichever comes first.

Compare an uninstrumented control with traced normal, lock-held, delayed
consumption and explicit withdrawal controls. Check that the same rejection,
single-send, socket and drain invariants hold and unknown fields are refused.
Trace loss makes attribution incomplete and must never turn a failure green.
