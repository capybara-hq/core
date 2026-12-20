# E2B PR 4: create finality (#2312)

Spec: `docs/superpowers/specs/2026-12-19-e2b-production-transport-design.md` §5.1, §5.2, §3.2 and
§10 (PR 4). Stacked on PR 3 (#2343: the brokered registration and the kernel-owned endpoint).

Production stays closed: everything here runs only behind `deviceProviderFixture` (spec §8 rule 1).

**Evidence the spec asks for (§10):**

- a lost reply, then adopt;
- a late commit, then an orphan that the sweep deletes;
- two matches bind none;
- reconcile racing a definite reply on two replicas;
- an early BullMQ fire under clock skew re-delays.

## Decisions taken here (within the transport's remit; recorded, not asked)

- **The profile comes from the template, resolved before the intent.**
  - The producer reads `GET /templates/aliases/<template>` through the `E2bEndpoint` with the
    route's head key.
  - The profile is `{ alias, templateID, cpuCount, memoryMB, diskSizeMB, timeout }`: the template's
    resources plus the config's `timeoutSeconds`.
  - `profile_digest` is sha256 over its canonical JSON.
  - `create` already refuses unless the template still matches this profile (e2b.ts), so a template
    rebuilt between intent and send refuses before any effect.
- **`request_digest`** (N6) is sha256 over the canonical JSON of `{ templateID, domain,
  sandboxMarker, deploymentMarker }`.
- **Reconcile failures are counted on the intent.** A new column, `reconcile_failures`, is needed
  because the 20-failure cap of §5.2.5 must be checkable by the guard.

## Tasks

1. **Migration `0296_device_e2b_create_finality.sql`** (expand only):
   - Add `device_create_intents.reconcile_failures integer NOT NULL DEFAULT 0 CHECK (>= 0)`,
     mutable in the guard and never decreasing.
   - The guard also allows a platform intent to go from `pending` to `abandoned_unresolved` under
     the reconcile's live claim: `OLD.claim_until > clock_timestamp()`, and the same non-zero
     `claim_generation`. It must also meet one of:
     - the failure cap (`reconcile_failures >= 20`);
     - the time cap (`created_at <= clock_timestamp() - 168 h`);
     - a `create_multiple` orphan record for the allocation already written in this transaction.

     The retired-pin path (0293) is unchanged.
   - Recompute the erasure catalog fingerprint and run the migration and guard tests.
2. **Profile and digests** (`sandbox/provider-transports/e2b-profile.ts`): `e2bProfile(config,
   template)`, `e2bProfileDigest`, `e2bRequestDigest`. Unit tests with golden values.
3. **The intent producer `E2bCreateIntents`** (`@Transactional`, org scope):
   - Caps: one pending intent per device and four per org, counted under the `XactLock`
     `device-e2b-create:<orgId>`. A create past a cap refuses before any effect.
   - `E2bMarkers.ensureInitialized()` runs **before** the snapshot (the PR 2 obligation).
   - Reserve the allocation (`reserved`, role `instance`) and snapshot the head version
     (`CloudCredentials`).
   - Insert the intent: `pending`, `request_digest`, a fresh `dispatch_lease`, and `dispatch_until
     = clock_timestamp() + 60 s`.
   - Add the outbox job `device-create-reconcile-<allocationId>` on `cap-kernel-maintenance`,
     delayed to `dispatch_until + 120 s`.
4. **Dispatch and settle** (the `create` action's `claim` / `record` for `e2bTransport`):
   - The one-use claim sets `dispatched_at` through the 0282 trigger and returns `dispatch_until -
     clock_timestamp()` from PG. The send aborts after that, never by the local clock.
   - A definite reply sets `identified` and `bound` in one transaction.
   - A definite refusal (E2B-format 4xx, or `DeviceRequestNotSentError`) sets `no_effect` and
     `retired`.
   - Anything else stays `pending`, and the caller gets `SandboxOperationOutcomeUnknownError`.
5. **Reconcile job** (`device-create-reconcile`, worker):
   - A PG gate on `dispatch_until + 120 s`; if it fails, the job re-adds itself for the remainder.
   - Claim the intent (`claim_generation`, `claim_until` 60 s).
   - Look up by the sandbox marker through the endpoint (100 per page, at most 10 pages).
   - Settle under `FOR UPDATE`, re-checking `pending` and the claim generation:
     - one digest match: `identified`, then `bound`;
     - several matches: `device_cleanup_resources` rows, a `create_multiple` orphan record, then
       `abandoned_unresolved` and `retired`;
     - no match: `no_effect`, then `retired`.
   - Failed lookups back off as `CloudRecovery` does. At 20 failures or 168 h, the intent goes to
     `abandoned_unresolved` with a `create_unresolved` orphan record.
6. **Wiring:**
   - The `device-e2b` resolver row serves `create` behind the fixture: the profile from the
     reservation, the producer, and dispatch through the endpoint.
   - Every other method keeps refusing until PR 5.
   - Metrics for intents pending, unresolved and multiple.
7. **Tests:**
   - integration: the producer's caps, `ensureInitialized` order, the claim timing, settles, and
     the reconcile's three outcomes, exhaustion and PG gate;
   - `container` (dual): reconcile racing a definite reply on two replicas;
   - the five §10 cases above.
8. **Docs:** deploy README (creating, the reconcile, the caps, metrics), the device providers
   skill, the spec's §10 status, and a kernel changeset.

## Coordinator rulings carried in (2026-12-19, on #2343)

- **Decision order accepted** (fresh epoch, then local leases, then the installed grant). The
  condition owed here: no single `E2bEndpoint` request on a replica without a lease may run longer
  than 15 s. Pin it in the endpoint: every request carries a deadline of at most 15 s, whatever
  the caller passes, with a test.
- **Private envd hosts approved as proposed.** The work lands in PR 5. This PR only marks the
  spec bullet approved.
- When this PR adds the producer that writes `device_cleanup_routes`, the producer's file joins
  `ALLOWED_ROUTE_WRITERS` in `test/sandbox/e2b-production-closed.test.ts`. It must be reachable
  only through the fixture-gated `device-e2b` row.

## As delivered (decisions taken during implementation)

- **The profile has no resources.** E2B's alias reply is only `{ templateID, public }`, so the
  profile is `{ alias, templateID, timeout }` (`e2b-profile.ts`). The template check before the
  send compares the `templateID`: a template rebuilt under the same alias refuses before any
  effect.
- **The producer runs inside the fixture-gated `device-e2b` row** (`e2bCreateEngine` in
  `device-e2b-host.ts`), with the broker's `bound.generation` as the allocation id, so
  `sandbox/e2b-create.ts`, the one entry in `ALLOWED_ROUTE_WRITERS`, is reachable only from there.
  It refuses inside a caller's transaction: the intent commits before the send.
- **One route per endpoint without a unique index.** The inventory relies on two routes sharing
  a digest, so the producer takes the `device-e2b-route:<deploymentId>` `XactLock` and looks again
  before minting a route.
- **A definite refusal** is a request the endpoint refused before sending (`E2bEndpointError.sent`
  false) or an E2B-format 4xx other than 408 and 429 (`e2bFormat`). An unreadable or non-E2B reply
  after the send, a 5xx, a timeout and a lost reply keep the intent `pending`. The caller may
  still see the broker's outcome-unknown error on a definite refusal; the ledger is authoritative.
- **A single match that is not this request's echo** (another template, domain or marker) is
  treated as several matches: recovery deletes it, and nothing is adopted. A listing holding
  another allocation's marker is not trusted (a failed lookup).
- **Re-delays carry the run time in the job id** (`device-create-reconcile-<allocationId>-<ms>`),
  so an early fire, a lost claim and a retry each add a distinct delayed job; the PG gate and the
  claim make extra runs no-ops.
- **Metrics:** `capybara.device.e2b_create_intents`,
  `capybara.device.e2b_create_refused{reason="cap"}`,
  `capybara.device.e2b_create_settled{outcome,by}` (`by` is `reply` or `reconcile`; outcomes
  `bound`, `no_effect`, `multiple`, `unresolved`) and
  `capybara.device.e2b_create_reconcile_failures`.
- **The late commit after `no_effect`** is the inventory sweep's `late_create` orphan (path a),
  covered by the integration test.
