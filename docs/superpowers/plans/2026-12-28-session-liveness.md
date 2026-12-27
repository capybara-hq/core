# Local session evidence delivery

Refs #2410. Follow the [evidence rules](../specs/2026-12-28-session-liveness.md).
Build on the existing grouped sidebar. Keep unverified states absent throughout rollout.

## Terminal evidence

1. Kernel owner. Trace admission, replacement, dropped starts, committed tree death and
   exact stop acknowledgment under the same binding. Write failing dual-replica tests for
   repeated receipts, death before acceptance, simultaneous restart and stale history.
   Project only confirmed latest-tree ends. Check both grouped and overflow queries,
   privileges, revoked permissions, archive, restore and query plans under long histories.
2. SDK and plugin owners. Add an optional disposition to the terminal evidence path
   after independent protocol review. Prove that absence is unknown and invalid input
   cannot change settlement. Wait for compatible packages before pinning. Cover all six
   drivers with durable state, missing state, failed persistence and unsupported resume.
   Keep stop acknowledgement and restart authorization separate.

## Positive evidence

1. Device and kernel owners. In an isolated fixture, trace a connection change during
   buffered delivery. Verify observation-time binding and expiry against shared authority.
   Measure the real heartbeat cadence, clock bounds and batch sizes before choosing
   validity limits. Record maximum stale display and renewal cost. Confirm no extra
   process launches, inventory scans or list-triggered machine calls.
2. Implement the independently reviewed transport contract and scoped state. Prove that
   expired, duplicated, reordered, malformed and cross-account input cannot create or
   extend liveness. Test multiple replicas, a partial batch, dispatch before acceptance,
   daemon replacement, sleep, wake and reconnect with the same surviving tree. Assert
   that a terminal tree cannot return to live, even on a new connection.
3. Plugin owner. Report readiness from each driver and renew only confirmed live trees.
   Simulate crashes before and after first output, lost acknowledgements, pending tool
   approvals, shutdown and service recovery. Check persistence ordering per driver.

## Display and acceptance

- Web and design owners. Reuse the shared sidebar and approved state marks. Verify native
  activity independently, reduced motion, accessible labels, long titles, touch and
  keyboard menus, collapse, expiry with delayed responses, offline tabs and stream replay.
  Test the composition with approvals, questions and unread output in light and dark themes.
- For each change run focused tests, fast verification, independent risk review and
  current-head CI. Verify release artifacts before deployment. Install compatible readers
  before producers. No automatic device approval. On actual hardware record tool, version,
  active, idle, crash, disconnected, reconnected and ended states, then observe the next
  authorized send. Verify continuity using a previous conversation fact. Record unsupported
  cases explicitly. Keep the milestone open until these results are in the capability matrix.
