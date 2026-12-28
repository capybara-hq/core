# Codex last completed context producer

Part of core #2410. Source baseline plugins b2f3b050.
Read core #2668 and verify #2670 on the released SDK and host before enabling output.
All file paths below are relative to plugins/local-agents.

## Wave 1. Admission and terminal handling

Driver owner, high risk. Start with the fake peer in test/daemon/drivers/codex.test.ts.
Distinguish last.totalTokens 310 from cumulative 520 and modelContextWindow 9500
from configured 10000. Test zero, overage, same-chunk start response and usage,
multiple samples, newer invalid samples and invalidation by compaction. Include
missing thread, mismatched turn, peer replacement in the same epoch, process
exit, stale callbacks, cancel before start acknowledgement, interruption with a
racing completed status, unsolicited goal turns and a queued successor.

Use daemon/drivers/codex.ts and daemon/protocol.ts. Scope samples to CodexTurn,
matching launch peer, epoch, current thread and synchronous acknowledgedId.
Only retain a pair of safe integers. Do not copy raw provider data. Ignore usage
before confirmed start. Invalidate on cancellation before awaiting the RPC.
Require an exact completed status and matching IDs in turn/completed. The generic
ended state also covers other outcomes. Do not change termination semantics.
Bind the validated pair before base.endTurn dispatches a queued successor.
Use the same immutable terminal for reportTurn and captured steers, including a
steer acknowledgement received after completion. Test late refusal, wrong IDs,
a new active turn and duplicate completion. Never infer a new user input.
Watch the driver's existing quality budget. Extract a pure helper if necessary.

## Wave 2. Transport

Transport owner, high risk. In daemon/events.ts require a bound successful,
uncancelled terminal. Rebuild only used and total. Pass through the released SDK
parser before persistence. No new metadata in session files, extra frames,
network polls or credentials. Exercise daemon/sessions/driver-events.ts,
daemon/sessions/store.ts and test/daemon/{emitter,outbox,session-journal,
restart,terminal-resume}.test.ts. Prove approval closure and terminal counts
remain identical for dropped samples, oversized batches and recovered outbox
delivery. A restored process needs new evidence. A saved terminal may replay
its original pair. No other driver emits readings in this change.

## Delivery

Verify the published SDK tarball integrity and minimum compatible kernel version.
Check the deployed service revisions, then pin, build and test in isolation.
Review each wave independently and review the integrated diff. Run focused
tests with one worker, fast checks and CI. Include the local-agents patch.
Verify package integrity, marketplace and daemon digest before owner approval.
On a real Mac check a successful turn, a steered turn, cancellation, resume
and history reload. Compare only counts and bindings. Do not log prompts.
Confirm no ring on missing evidence, no changes to cloud compaction, and no
effect on account quota. Web design acceptance remains independent.

## Supporting evidence and scope

Follow the [context design](../specs/2026-12-28-local-context-window.md).
Recheck the implementation against current plugins main before starting.
The protocol measurements in the design are an isolated fixture, not a
production reading. Compare the official SDK parser against the same terminal
with and without the two counts, including a malformed newer sample. Verify
both source and emitted daemon with the pinned SDK. Check that older journal
entries replay without a reading and never acquire one from a later process.

The coordinator owns the release gate, changeset and matrix. Keep the device
producer separate from the [Web reader](2026-12-28-local-context-web.md).
Ship the Web reader first. Verify all serving replicas, actual registry
integrity and device approval before reporting a working meter. Disabling
the producer must leave history readable. Recheck normal authorization for
old files. Never treat an older service digest as preapproved.
