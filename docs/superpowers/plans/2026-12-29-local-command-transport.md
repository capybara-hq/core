# Deliver live local commands

Part of #2410. Follow the [transport design](../specs/2026-12-29-local-command-transport.md).
Each step has its own branch and independent review. Keep mutations off
until the receiver, lifecycle and live authority checks are all present.

## 1. Contract and inert readers

For the read path in steps 1 and 2, follow the
[existing-session read plan](2026-12-29-existing-session-reads.md).

SDK owner. Define closed catalog, goal observation, command, receipt and
result decoders in packages/plugin-sdk. Expose optional callbacks on
conversation-target@1 with person-bound arguments. Keep catalog and goal
reads separate. Define bounded unknown, absent and unavailable responses.
Test untyped and typed values, own keys, malformed arrays, duplicate names,
Unicode byte boundaries, inherited fields, absent versus empty hints,
unknown operations, diagnostics and unrecognized goal status. Include
fixtures from Claude, ACP and Codex. Generate the SDK API report and
changeset. Verify in-process and isolated round trips before consuming it.

Kernel owner. In packages/kernel/src/conversations/external add owner-only
read routes and platform exclusions. Add the migration, forced RLS,
scope checks, revisions and read ordering. Enforce no-store and bounded
retention. Test two replicas with delayed reads, a second owner, stale
project, placement or consent, scope change away and back, revoked access,
reconnect and missing service. Assert zero installs, ensures, wakes,
prompts, title jobs and passive status changes. Return unsupported until
a verified host callback exists. Test the interactive session guard against
personal tokens and platform calls. Prove a single-use invocation cannot
be moved to another payload, principal, operation, host or isolation mode.
Check that generic hostRequest and ensure are unreachable with that handle.

## 2. Publish the read path first

Plugin owner. Pin the released SDK and kernel. Extend the existing target,
daemon and session manager with read-only calls for a verified live binding.
Use the private command snapshots and Codex goal adapter. Require a fresh
live observation for Codex capability, never just a version string. Bound
all decoder inputs and evidence. Test the packaged service against the
new kernel. For Codex, Claude Code, Antigravity, Copilot, Kimi and Qwen
record actual source, version, supported actions, argument metadata and
negative evidence independently. Never infer support from another tool.

Web owner with visual review. Integrate on-demand reads with the shared
Composer. Test usage, namespace collisions, literal text, empty catalogs,
unsupported commands, stale replies, mode changes, keyboard, touch and
screen readers. Preserve native skills and drafts. Confirm compact, medium
and wide previews in both themes with the maintainer before enabling UI.

## 3. Durable operation receiver and autonomous work

Kernel and SDK owners. Add typed operation intake and status. Test key
reuse with matching and conflicting input, repeated concurrent submits,
expiry during lock waits, two workers, database rollback, archive and
revocation. Simulate crashes either side of dispatch, lost acknowledgements,
reordered terminal reports and a second action racing late reconciliation.
Assert at most one mutation, no operation text in logs or outbox, no orphaned
sealed values, no grant changes and no automatic resend.

Hold worker A after claim, settle unknown on worker B, then read unchanged
state and attempt another operation. Check refusal until a higher-fence
drain or verified process retirement. Release A before and after the drain.
Test send and resume races and an unresolved provider call. Confirm that
both suspended-service boundary checks retain the exact Stop binding, that
legacy abort cannot pause, and that owner Stop is observable after reload.

Implement the [goal lifecycle gate](2026-12-28-codex-goal-controls.md)
before enabling actions. Prove turn admission, accounting, replay, stop
and approval handling for autonomous starts without artificial user input.
Review changes to model input separately and run drift fixtures before and
after any such change.

## 4. Explicit actions and acceptance

Driver and Web owners. Test both pause and interrupt orders, timeouts,
pending answers and successors. Keep ordinary Stop working independently.
Prove set, pause, resume and confirmed clear against the real provider
protocol in an offline fixture. Verify a refused command stays a draft
and never becomes a prompt. Check app reload, cross-replica readback,
manual recovery after uncertainty and unavailable actions.

Coordinator. Run focused suites, fast verification, CI, release checks,
all-replica health checks and artifact validation in order. Verify new
readers before enabling a producer. Ask the device owner to approve any
new files and confirm the interaction on their device. Do not count a
protocol fixture as live acceptance. Record versions and outcomes without
storing objectives or transcripts. If authority or lifecycle evidence
fails, disable new operations, preserve receipts and reconcile in-flight
work without repeating it.
