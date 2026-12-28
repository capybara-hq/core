# Codex goal controls and Stop

Part of #2410. Follow the [session command design](../specs/2026-12-28-local-session-commands.md).
The first task is independently testable inside capybara-hq/plugins. It does
not register a new action. The later gates require separate contract review
and coordinated core and plugin releases before an owner can run a goal.

## 1. Verify the driver protocol without enabling it

Codex driver owner, high risk. Own plugins/local-agents/daemon/drivers/codex-goal.ts
and plugins/local-agents/test/daemon/drivers/codex-goal.test.ts. Implement a
driver-private adapter with a fakeable peer. Take an immutable binding to
the live process generation, thread, expected turn and current goal observation.
Read the live binding before sending and after every wait. Never use the
browser to supply process IDs, methods, origin or policy decisions.

Use thread/goal/get, thread/goal/set and thread/goal/clear only for reviewed
Codex versions. Require the owner action for mutations, set user origin in
the adapter and send only the requested fields. Preserve objective and token
budget when changing status. Do not send a new prompt on resume. Treat unknown
states as unavailable. Do not infer permission from a successful read.
Test missing and malformed results, false clear, duplicate or late replies,
changes of thread or process, unsupported status, objective replacement,
cancel before send and response loss after application. Never retry a
mutation after an ambiguous result. Reconcile by reading the same thread.

Test the Stop table in the design with a controlled clock and deferred
replies. Pair turn/interrupt with an exact thread and provider turn ID.
Exercise both orders of terminal delivery and pause acknowledgement, a
never-resolving pause, a new turn arriving while paused, and an existing
approval request. Check that no path writes a new objective, clears, resumes,
answers a request, or interrupts a different turn. A late result cannot
settle a newer request. Test ordinary stop with no goal support separately.

## 2. Bind work to an authorized conversation

SDK and kernel owners, high risk. Review the public types and runtime
validation before any consumer. Define owner-only catalog reads and typed
operations with revision and idempotency keys. Keep commands and objectives
out of liveness receipts. Recheck membership, ownership, placement, approved
host instance, working directory, active mode and policy at dispatch.
Record intent and enqueue through the transactional outbox. Use a durable
claim across replicas. A duplicate after uncertain dispatch must reconcile
the operation, never reissue it. Validate two workers, stale revisions,
archive, revocation, restart, no active process and ambiguous outcomes.

Driver lifecycle owner, high risk. Integrate only after the receiver can
account for autonomous turns. In daemon/drivers/codex.ts and daemon/sessions
bind each turn/started to a permitted tree, thread and current goal, including
a turn started by resume or continuation with no new user input. Enforce
ordinary tool approvals and stop on loss of authority. Verify usage and
terminal events once per turn, replay and ordering across reconnects,
pending answers, timeouts and duplicate starts. Do not fabricate messages
or attribute continuation output to the preceding turn. Keep mutations
disabled until these tests pass.

## 3. Interaction and release

Web owner and visual line. Reuse the shared Composer. Show supported slash
commands, argument hints, current status and explicit actions. Choosing an
item only edits the draft. Preserve literal text entry and never submit a
failed action as a chat message. Cover partial Stop results, loss of focus,
cancellation, manual resume and keyboard and touch navigation. Obtain visual
confirmation at compact, medium and wide widths in both themes.

Coordinator. Require independent reviews, fast checks, CI and compatible
published SDK and host before enabling the producer. Verify package integrity,
then have the owner approve changed host files. On a dedicated read-only
conversation verify a goal, Stop during work, the preserved objective on
reload, no automatic continuation, one manual resume, actual subsequent
progress and separate clearing. Retain the ordinary stop regression and
record each other driver's own catalog and unsupported reasons independently.
