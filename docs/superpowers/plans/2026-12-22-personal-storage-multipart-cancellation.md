# Personal storage multipart cancellation implementation plan

Follow the [approved boundaries and proposed implementation](../specs/2026-12-22-personal-storage-multipart-cancellation-design.md)
from `40ef6851f`. Stop after the design commit for independent review and
explicit implementation handoff. Each subsequent step starts with a failing
test or existing reproduction, records the failure, then makes the smallest
change and reruns the controls. Report each review SHA to the coordinator.
Keep production dispatch disabled until all authority checks are connected.

## 1. Freeze both failure windows

- [ ] Run the baseline offline with
  `pnpm exec vitest run --project kernel-unit --maxWorkers=1 packages/kernel/test/extensions/isolated-object-store.test.ts`.
  Reproduce the two missing warnings for cancelled pending Creates and the
  ordinary fetch attempted on retirement with a known ID. Keep the real
  private-lease, alias-removal and live controls. Preserve Linux run
  `157014318710` as the known-ID service baseline.
- [ ] Add gated tests through the real public adapter in
  `extensions/isolated/revision.ts`. Independently block the Create response
  and DELETE acknowledgement. Assert public failure, stopped input, no new
  steps and zero post-retirement ordinary calls before releasing either gate.
  Use injected clocks and deferred signals. No fixed sleeps or retries.

## 2. Establish a durable fence

- [ ] First demonstrate the missing schema and failed denial cases on real
  PG in an allocated window. Add only migration
  `packages/kernel/src/migrations/0309_personal_storage_cleanup.sql` for the
  platform policy, short-lived attempt rows, constraints, expiry index and
  grant mutation trigger. Keep 0308 byte-identical. Leave unrelated migration
  numbering to integration. Update `kernel-schema.ts` and
  `erasure/org-catalog.ts` with ownership reasons and this branch's measured
  catalog fingerprint. No org data or object identity in the tables.
- [ ] Implement a kernel policy store with transactional intent, consistent
  lock ordering, primary reads, epoch CAS, spent claims, expiry and bounded
  sweeping. Test rollback, disabled tombstones, generation changes, missing
  rows, stale approvals, overflow and failed commit acknowledgement.
- [ ] In `extensions/revision-grants.ts` distinguish explicit whole revoke
  from key changes. Cover every grant writer, including replacement and
  restore. Test unmarked SQL updates, last-key withdrawal and independent
  alias denial after whole revoke. Ensure live-only rejection cannot roll
  back an authorized fence. Verify a stale actor cannot affect a new binding.
- [ ] Run `pnpm check:migrations`, `pnpm check:applied-migrations --base 40ef6851f`,
  `pnpm check:org-filter`
  and the real `packages/kernel/test/db/kernel-schema-drift.test.ts` plus
  the `orgCatalogDrift` assertion in `deployment-profile.dual.test.ts`. Record migration head, measured fingerprint,
  row constraints and results from a clean database and an upgrade from
  the branch's 0308. Verify a second migration pass has no effects.

## 3. Bind operator consent and local admission

- [ ] In `extensions/bootstrap-review.ts` demonstrate failure with an old
  preseed, mismatched policy or revoked epoch. Add the versioned clause to
  personal review display and batch calculation. Bind initial approval
  transactionally. Implement audited withdrawal and explicit epoch-bound
  reapproval in `apps/capybara/src/commands/bootstrap.ts`. Test private,
  public-only, custom and generic reviews, CLI stale confirmations and
  config replay across restarts. Document the operator procedure.
- [ ] Align `tools/release/src/bootstrap-preseed.ts`, the preseed check and
  personal launcher fixtures with the canonical default descriptor. Verify
  generated approval against effective Compose configuration, including
  `OBJECT_STORE` normalization. Preserve generic hashes and reject drift.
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
- [ ] In `revision.ts` separate synchronous sealing from tracked owner
  completion. Cover simultaneous cancel, ctx retirement and revision loss
  before ID delivery and during a blocked part. Test repeated close, pending
  completion, late callbacks, GET release and ordinary pool shutdown. Keep
  the generic constructor unprivileged. Verify one sanitized unconfirmed
  warning for each uncertain outcome and none after confirmed cleanup.
- [ ] Wire role shutdown and lease loss. With fake clocks spend 4.9 seconds
  on the response and allow at most 0.1 seconds for everything remaining.
  Include PG stalls, suspended senders, profile expiry, early shutdown,
  repeated cancellation, and owner saturation. Require bounded memory,
  released charges and no early clean profile release on failed drain.

## 5. Prove cross-replica behavior on PG

- [ ] Coordinate exclusive PG/Valkey access first. Add a dedicated dual test
  alongside `packages/kernel/test/extensions/deployment-profile.dual.test.ts`
  and register it in `packages/kernel/test/container-tests.json`. Run with
  one worker and separate replica connections. Use commit and wire gates.
- [ ] Let A reserve and B withdraw the whole revision alone. In both timing
  windows verify ordinary shutdown before release and exactly one matched
  abort under the surviving policy. Repeat with B withdrawing the alias
  before, concurrently with and after whole revoke, including same-transaction
  denial and A→B→A restoration. Require epoch invalidation and zero claims
  following denial. Delay or drop notifications and stall the primary.
- [ ] Pause A on either side of the claim commit. Verify refusal before
  claim, bounded cancellation after claim and accurate pending versus
  drained reporting. Repeat after A dies and B restarts. Prove no replay.
  Capture red and green commands, replica roles, ordered commits, epoch
  deltas, claim and wire counts, terminal reason and expiry evidence without
  logging secrets, object keys or upload IDs.

## 6. Verify the integrated behavior

- [ ] Rerun the offline controls, bootstrap review, CLI and deployment
  profile tests, schema drift, migration and preseed checks, typecheck,
  lint and relevant package changesets. Coordinate every container window.
- [ ] In the allocated Linux run, coordinate with the owner of
  `packages/testing/test/personal-storage.container.test.ts`. Require
  begin success before known-ID revoke, GET released, one paired DELETE
  with successful response, zero cleanup failures, zero active uploads
  and no committed object. Independently gate pending-ID delivery. Keep
  gateway pairing and operator inspection outside production authority.
- [ ] Report the exact SHA, commands, run ID, sanitized counts, failure
  cases and any missing evidence. Return the resource window and wait for
  independent review. No production rollout is part of this plan.
