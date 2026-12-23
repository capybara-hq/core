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

## Reserved DELETE installation contention

A local regression held only the configuration lock without changing
credentials. The reserved DELETE held an exclusive installation lock and
blocked the periodic reader until its observed proof expired. The same
case passed with shared installation locks, a renewed proof across the
first 100 ms, one claim and a signed DELETE on the original connection
acknowledged with 204. This isolates one cause under controlled contention.
It does not identify the cause of earlier CI failures.

The development tree passed all 37 bootstrap cases in one run. Repeat the
following on the integration tree with a single worker and isolated stores.

- [ ] Run the entire personal storage bootstrap file. Check the 16 original
  cases, nine proof scenarios and 12 reservation cases exactly once each.
  Require simultaneous renewals for the two-owner configuration wait.
  For pair, pending and initial, use an independent installation writer
  and distinguish each waiting reader from the credential check. Preserve
  the late delivery, independent withdrawal and normal controls.
- [ ] Verify exclusive POST and omitted-method checks and compatible DELETE
  reads. A conflicting row probe alone cannot identify the holder during a
  concurrent refresh. Check the queued writer commits before a later reader
  sees its row version. This demonstrates progress for that queue only.
- [ ] Verify a real SQL claim refuses committed writes, clears and independent
  withdrawal after verification, with no spend or delivery. Verify rollback
  permits one acknowledged request. Require release and original epoch drain.
  Run the multipart and guard unit files and the dual-replica policy file.
- [ ] Separately cover same-value and shadowed writes, secret rotation and
  restoration, A to B to A within and across transactions, alias changes and
  rollback during the wait and before claim. Verify credential generations
  per affected transaction. Policy tests alone do not exercise both windows.
- [ ] Assess reversed lock acquisition and pool pressure separately. Keep
  the original deadlines, notification fences and startup checks. Run the
  formal deployment acceptance separately from local concurrency tests.
