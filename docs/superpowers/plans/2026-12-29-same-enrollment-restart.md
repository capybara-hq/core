# Implement owner-confirmed local service recovery

Follow the [recovery design](../specs/2026-12-29-same-enrollment-restart.md)
for #2410. Ship the first phase without activating recovery. Never expose
a partial recovery protocol. A separate follow-up plan must fix the wire
and database details before starting the second phase.

## Phase 1. Preserve exact launcher evidence

1. Device storage owner, high risk. In packages/device/src/services add
   private restart evidence helpers. Consume the existing placement bucket
   and host launcher record under their owner-only directories. Compare
   service, original enrollment and placement, generation, files digest,
   entry, old boot, launcher correspondence, pending, stopping, stopped and
   unsent IDs. Return a bounded immutable local candidate with no token,
   or no evidence. Reject symlinks, unsafe files, malformed JSON, ambiguous
   or duplicate IDs, partial or stale observations, mixed launches, missing
   boots and non-macOS sources. Scope the helper to local-agents.agents.
   Never call recover, settle, retire, sweep or launch from this inspection.
   Test synthetic three-tree snapshots, wrong identities, same-count
   substitutions and record changes. Evidence cannot establish attempted
   delivery without the separate platform history check.
2. Device persistence owner, high risk, after step 1 review. Add a private
   bounded journal in the connection state with a distinct format. Bind
   the candidate to the validated enrollment, snapshot ID, immutable
   work projection, expiry and original boot. Record preparation and
   subsequent boot observation with durable writes under the device state
   lock. Consume only exact pre-existing prepared records. Preserve
   cancellation, reject superseded records, and never let a delayed write
   replace the current attempt. Exercise interruption at each write,
   missing launch data, changed token, expiry and duplicate delivery.
3. Device lifecycle owner, high risk, after step 2 review. Integrate only
   the passive capture for already prepared records in staged-device.ts
   and services/host-launcher/sweep.ts. Preserve the normal sweep outcome
   and ordering. The preflight does not authorize exit. Persist the cause
   before original evidence disappears. Verify fresh and resumed sweeps,
   mismatched boots, reused service names and partial file loss. Assert
   that all pending trees still block installation and that no process
   is signaled by the evidence helper. Leave preparation unreachable until
   the reviewed transport and kernel are ready.

Each step gets a task branch, focused device tests and fresh independent
review. Test with synthetic records and injected boot sources only.
Integrate with a device patch changeset, run fast verification and affected
tests, and obtain a whole-branch review. Do not install the resulting
binary on a personal machine as part of this phase.

## Subsequent integration gates

- SDK owner, high risk. Define negotiated, bounded, strictly decoded dial-in
  messages. Test duplicate members, old peers, direction, expiry, phase
  separation and absence of new authority on all generic request paths.
  Generate the public API report and changeset before consumers.
- Kernel owner, high risk. Implement forced-RLS records for preparation,
  review, decision and delivery in packages/kernel/src/migrations and db.
  Use the device authority and placement locks, matching dispatcher
  history, audit and outbox. Revalidate after lock waits. Test concurrent
  replica decisions, revoked owner, change away and back, stale session,
  same-count substitution, partial rollback and ordinary stop races.
- Device and gateway owners, high risk. Bind challenges to the original
  verified key and current authenticated session. Persist both sides before
  indicating restart readiness. Test interruption before and after decision,
  fresh-session delivery of only the committed record, exact acknowledgments,
  no admission until both sides finish and refusal on authority changes.
- Web owner, high risk. Add the owner-only review in device details after
  visual confirmation. Test cancellation, refresh, expiry, missing evidence,
  double submission and keyboard and touch operation. No passive dialog.
- Coordinator. Require real kernel and simulated device end-to-end tests,
  independent final review, green CI and published artifact verification.
  Request separate permission before any real device action. Never infer
  successful recovery from release or connectivity alone.
