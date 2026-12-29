# Local first-send approval delivery plan

Implements the [waiting design](../specs/2026-12-29-local-start-approval.md)
for #2410. Ship core before enabling the target change.

## 1. Core contract and decision evidence

- [ ] Add the optional SDK error field, API report, SDK changeset and
  kernel image changeset. Restrict the isolated transport to kernel
  responses for host ensure. Test round trips, malformed inputs, provider
  spoofing, other operations and a target that reads only the old code.
- [ ] Distinguish a committed first review from setup in HostIntents and
  ensure. Prove rollback cannot emit the signal. Test denied ceilings,
  stale plans, account and machine changes, unrelated decisions and a
  missing device grant without a new review.
- [ ] Exercise two replicas with the target returning silently. Race
  approval, denial, expiry, stop and archive against the original return
  and duplicate jobs. Assert cursor, message claims, device calls, actual
  terminal count and title candidate. Check that failed and ambiguous
  exchanges cannot call the title model. Check one eligible title job
  after approved success and a manual rename during the wait.

## 2. Core owner projection and Web

- [ ] Add the scoped read projection and transition hints. Reuse the
  existing decision and delivery machinery. Test cold reads, missed hints,
  revocation, hidden viewers and out-of-order refreshes. Bound list
  queries independently of row count if projecting into groups.
- [ ] Coordinate shared thread and sidebar files with the visual line
  before editing. Confirm the waiting state with desktop and 320 px
  touch previews in both themes. Cover focus, one device link, reload,
  expiry, return after approval, restart, real failure and historical
  recovery. Preserve old plugin behavior during rollout.
- [ ] Independently review authority, isolation, settlement and Web.
  Run targeted tests, fast verification and required PR checks. Verify
  released SDK integrity and core deployment health before target rollout.

## 3. Local target and live acceptance

- [ ] Pin the released SDK in plugins. Handle the flag only on first
  launch. Test both isolation and direct execution, old errors, a real
  refusal and restart. Assert no synthetic terminal, daemon call or
  started marker during review. Ship a patch after independent review,
  fast verification and green CI. Match npm and marketplace integrity.
- [ ] On the next genuine file change, with the owner's participation,
  verify one first send, one waiting prompt, personal approval, one
  reply and a short title when eligible. Check title usage once and
  no stale failure after reload. Use isolated fixtures for negative
  paths. Never revoke a live grant just to trigger a review.
- [ ] Record host and plugin versions and separate ordinary and reviewed
  starts in the acceptance ledger. Roll back the target first if needed.
  Leave historical titles and manual edits untouched.
