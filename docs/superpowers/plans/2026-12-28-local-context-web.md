# Last-response context in the local Composer

Part of #2410. The [design](../specs/2026-12-28-local-context-window.md) and
[reader plan](2026-12-28-local-context-window.md) merged in #2668. The event
reader merged in #2670. The owner approved reusing the existing ring and the
last-response wording in the isolated preview. Keep the native meter and
manual compaction from #2663 intact. No SDK publication, device interaction,
extra network read or new server state is needed for this Web change.

## Wave 1. Independent presentation and selection

1. Design owner, normal risk. Own packages/design/src/conversation/
   composer-options.tsx and context-meter.tsx, src/i18n.ts and focused tests
   under packages/design/test. Add an optional last-response discriminator
   to the exact-count variant of ComposerUsage.context. Use the same localized
   description for the accessible name, tooltip and details. Show the approved
   phrase “上次回复时上下文已用” and its English equivalent with the percentage.
   Preserve exact numbers, overage and confirmed zero. Keep native percentage
   and account-only displays unchanged. A historical reading cannot offer
   compaction. Test keyboard activation, hover and touch. No new container,
   button or custom style in Web.
2. Web selector owner, normal risk. Own a pure local-context helper beside
   apps/web/src/lib/timeline-external.ts and focused tests under apps/web/test.
   Consume the existing committed ConversationEvent union. Return a numeric
   pair or undefined. Identify the latest admitted input by messageId and its
   bound successful terminal. Require the correct conversation, a complete
   contiguous exchange and matching tree evidence. Test a truncated head, a
   gap, later unmatched input, older steered completion, conflicting duplicate,
   exact replay, failure, absent IDs, unknown terminal, malformed numbers,
   zero, overage and ignored notices. Never borrow a prior reading or assume
   the current model's configured window. Avoid sorting or scanning a transcript
   for each row. Do not inspect user or assistant text.

## Wave 2. Owner view

Web integration owner, normal risk. Consume both reviewed results in
apps/web/src/components/conversation/ConversationView.tsx. Use the committed
event list already displayed for the route. Restrict to the current owner,
org, device and local-agents external target. Hide on uncertain identity,
loading, pending sends, active or waiting turns and incomplete recovery.
Test a cross-account or route switch, reconnect, restored archive, mode
change and event tail paging. Reconcile the existing sidebar receipt changes
from #2662 without changing when replies are marked read. No fallback to a
native usage calculation for an external conversation. Leave native properties,
thresholds, retry focus and account quota untouched.

## Integration

Coordinator owns the image changeset, evidence and release. Require independent
reviews per area and a fresh whole-branch review. Before pushing, run focused
tests, Web typecheck, Web UI checks and fast verification. Exercise the real
Composer in isolated Chromium at 320, 768 and 1440 in both themes. Confirm the
summary, details, focus return, no overlap with send or stop, no compaction
action, and no speculative requests. Include an unbound event with a plausible
value to prove the ring disappears. Keep the CI visual gate. Record real
device acceptance only after the [producer](2026-12-28-local-context-producer.md)
delivers a measured pair and a later missing sample clears it.
