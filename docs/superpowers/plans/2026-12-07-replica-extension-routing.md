# Replica-local isolation degradation implementation plan

Issue #1609. Implement the bounded automation fallback and operator
diagnostics in the [design](../specs/2026-12-07-replica-extension-routing-design.md)
after approval. Start with a focused regression for each changed entry point.

## Task 1. Carry and display replica-local status

- Inspect `packages/kernel/src/extensions/host.ts`, `sources.ts`, and
  `isolated/status.ts` for the desired revision, active registration and
  `isolation_unavailable` reconciliation results. Reuse the shared freshness
  check in `approved-permissions.ts` and the existing replica incarnation.
  Add or tighten the local refusal read as needed for a known plugin and exact
  revision. Cover install and config sources and stale/healthy transitions.
  Preserve status-write repair and isolation enforcement.
- Project sanitized replica degradation and the serving summary through
  `extensions/admin-view.ts`, `extensions/permissions.schemas.ts` and the
  existing super-admin isolation report under `admin/overview.service.ts`.
  Reuse compatible fields where possible. Verify that org admins and tokens
  without the existing super-admin read authorization cannot read the
  diagnostics. Test success, a previous revision in service, no serving
  replica, all reports stale, and absence of raw probe detail.
- Update the existing extension details and isolation/placement views under
  `apps/web` and en/zh messages. Use the existing status components and
  query conventions. Run the relevant web tests and use `visual-update`
  if an existing visual baseline needs updating.

## Task 2. Delay durable trigger dispatch before any extension execution

- In `automations/events/dispatcher.ts`, return a typed defer-until decision
  only for positively identified local isolation failure on an otherwise
  authorized exact revision with the trigger-source point. Keep an approved
  and locally registered source on its normal path. Confirm that a stale
  report, another digest with the same version, an org switch-off, a
  different plugin, or a revoked grant cannot authorize local execution.
- In `runtime/maintenance.ts`, handle that decision using the existing
  `process(job, token)` token. If needed, extend the internal job data type
  in `automations/job-ids.ts` for the persisted wait marker. Keep producer
  data, enqueue and deterministic ID unchanged. Use the existing
  `moveToDelayed` / `DelayedError` pattern in `runtime/waits.ts` and verify
  that the marker is persisted before the delay, delay bookkeeping does not
  enter failed-job logging, and the maintenance worker has no start cap
  that can preempt the budget. Compute the deadline from the existing
  `trigger_events.created_at`. Settle expired pending events via the
  existing terminal write, preserving idempotency. Verify that source
  execution timeouts retain their existing retry behavior.
- Extend `test/automations/dispatch.test.ts` and `dispatch.dual.test.ts`.
  Control which worker claims once, then release the existing delayed job
  to a worker serving the revision. Assert the first worker runs no source
  code, the job ID and retry budget persist, and a delivery is recorded
  once. Cover expiry, recovery, grant revocation during the wait, and rollout
  with equal version strings and different digests. Use controlled clocks,
  queue events or explicit claim coordination, including in the all-degraded
  test. Assert that both gates are necessary: an admitted revision with an
  ordinary local absence keeps its existing outcome, and a confirmed
  isolation refusal for a revision whose grant is missing or revoked does
  not delay. Only confirmed isolation refusal with current authorization
  moves the job to delayed.

## Task 3. Identify synchronous failures on the receiving replica

- Follow existing HTTP dispatch, tool registry/execution and provider
  resolution through `http/plugin-dispatch.ts`, `tools/registry.ts`,
  `tools/pipeline.ts` and `extensions/point-defaults.ts`. At the existing
  unavailable boundary, carry the typed local isolation reason for known
  authorized targets and use it for the user-facing text and structured
  log. Reuse the Task 1 seam. Keep discovery and authorization ordering,
  error codes, provider resolution semantics and request lifetimes intact.
  Surface the cause only where the receiving caller already knows the target.
- Extend the existing `test/extensions/isolated-unavailable-replica.dual.test.ts`
  and targeted dispatch/registry/provider coverage. Verify local failures
  identify isolation unavailability, healthy replicas are unaffected,
  unrelated reasons keep their ordinary responses, and unknown and
  unauthorized targets gain no replica or extension diagnostics.

## Task 4. Verify and prepare for independent review

- Review the diff for organization scope, exact revision binding, freshness,
  lock loss, deadline races, duplicate claims, and redaction. Exercise the
  org-scoped regression with forced RLS.
- Run `pnpm verify --fast` and focused tests from the repo root, including
  `test/automations/dispatch{,.dual}.test.ts`,
  `test/extensions/{isolated-unavailable-replica.dual,admin-view.http}.test.ts`
  under `packages/kernel`, and any changed HTTP, tool, provider or Web suites.
  Run without test retries, fixed sleeps, or individual timeout overrides.
- Open a ready PR linked to #1609. Report verification and the pending-event
  deadline behavior. Request the coordinator's independent review of
  replica status privacy, job ownership, and isolation refusal semantics.
