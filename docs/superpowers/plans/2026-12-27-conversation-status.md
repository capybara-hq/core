# Show actionable conversation state

Refs #2410. Follow the [location sidebar design](../specs/2026-12-27-location-sidebar.md).
Build on the shared row after location integration. Deliver independently reviewed slices in
the order below. Each slice includes its tests, changesets and browser acceptance.

## 1. Action required

- SDK owner, high risk. Audit conversation-target.ts request normalization and all six drivers.
  Define an optional typed purpose for requests without changing who may reply. Test missing,
  unknown and invalid values. Update the SDK report and changeset. Review before consumption.
- Kernel owner, high risk. In external-conversations.service.ts and native run projections,
  join actionable requests for this viewer without returning details. Test simultaneous
  requests, close, answer, expiration, revocation, disconnect and receipt replay. Verify that
  waiting for children never prompts the user. Test the same cases on a second replica.
- Design and Web owners. Show the short action label instead of time and expose its meaning
  in the accessible description. Collapse without hiding urgency. Verify the next actionable
  item replaces a resolved one, including reconnect. Verify existing answer flows are unchanged.
- Plugin owner after SDK publication and kernel support. Map actual driver prompts to purpose.
  Never infer a permission from text. Verify an interactive question and a permission separately
  on each supporting tool. Record unavailable sources and the exact versions tested.

## 2. Liveness

- Protocol owner, high risk. Trace local-agents/daemon/sessions.ts open, stop, recovery and exit
  before choosing a signal. Produce a contract for reported session generation and resumability.
  Keep process IDs private. Validate the signal against the current service and conversation
  binding. Reject old generations and out-of-order events. Review together with the device owner.
- Kernel and plugin owners in dependency order. Test tool crash, normal completion, sleep, wake,
  service replacement, stop during approval, undelivered start, restart and archive. Simulate
  reordered events across replicas. Assert no list-driven service starts or global probes.
- Design and Web owners. Render active, confirmed idle and stopped icons with reduced motion
  and accessible names. Leave unknown unmarked. Observe the real next message after a resumable
  stop and check that a terminal failed start never promises automatic restart.

## 3. Unread

- Kernel owner, high risk. Design a scoped monotonic acknowledgement against the event log and
  current visible output. Plan an immutable forward migration with forced RLS if needed.
  Extend the HTTP contract with a bounded idempotent write and update platform parity. Check
  old histories, isolation, two tabs, a late acknowledgement, concurrent completion and deletion.
  Reading never appends model input or changes latest activity. Independently review before Web use.
- Web owner. Acknowledge only after the relevant output is visible. Exercise background tabs,
  scrolling, route prefetch, late stream replay, hidden tool output, self messages, user requests,
  reconnect and archived restore. Confirm the dot is independent of pending action and activity.

## Verification

Keep a capability matrix for native and each of the six local drivers. For every slice run
focused tests, fast verification, current-head CI and fresh integrated review. Use official
visual workflows for changes. Coordinate SDK, Web and plugin release order. Require owner
confirmation of new file approvals. Recheck actual status transitions after deployment before
closing the corresponding row in the ledger.
