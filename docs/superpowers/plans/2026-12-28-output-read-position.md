# Delivering owner read positions

Part of #2410. Follow the [unread reply design](../specs/2026-12-28-output-read-position.md).
One release phase. Integrate with the shared indicator from #2656 after its visual gate.
Keep device reporting, steering and native title updates separate.

## Wave 1

1. Kernel storage owner, high risk. Add the next forward migration under
   packages/kernel/src/migrations and the corresponding database types. Implement
   the sparse projection and the response classifier beside conversations/event-log.ts.
   Use only the new inserted rows of EventLog.write. Cover idempotent and mixed batches,
   failed transaction, empty output, narration, external drafts, replay seeds and the
   first live reply in a historical conversation. Inspect existing copy, fork and
   replay paths before integrating. Test cross-org isolation with real RLS and deletion.
2. Web timeline owner, normal risk. In apps/web/src/lib/timeline/types.ts,
   timeline/fold-messages.ts and timeline-external.ts carry the original committed
   sequence on eligible prose. Preserve stable rendering keys. Test the shared answer
   boundary, including a streaming draft promoted in place, text plus thinking and
   tool narration. No receipt or shared design edits yet.

## Wave 2

3. Kernel API owner, high risk, after storage review. Add the POST receipt and bounded
   batch projection to the conversation endpoints and list services. Follow existing
   authenticated session guards and owner checks. Cover platform operation parity.
   Two replicas must interleave append and acknowledgement in both orders. Exercise
   stale and future sequences, deletion, lost visibility, archive and restore, revoked
   membership, owner and org mismatch and non-interactive callers. Prove no changes
   to pending actions, timestamps, event count, replay or group pagination. Check the
   page query count with several expanded locations and a large historical account.
4. Web interaction owner, normal risk, after timeline review. Build an isolated
   visibility and coalescing hook beside Thread.tsx using an injected receipt callback.
   Exercise offscreen long replies, coverage by a drawer, hidden tabs, scroll return,
   missing observers, two mounted views, identity changes, failed receipts and rapid
   replies. Coordinate any shared view change with the visual owner first.

## Wave 3 and acceptance

5. Web integration owner, after API and interaction reviews. Wire the HTTP receipt,
   scoped query invalidation and the existing sidebar unread field. Test real first
   and expanded pages, background cache warming, reconnect after missed hints, and
   an older response arriving after a new reply. Keep data loading independent of
   the process clock. No optimistic clearing, changes to permissions or new scanning.
6. Coordinator. Require independent review of the assembled branch. Verify migrations,
   API and platform parity, the changed files, local fast checks and required PR checks.
   Capture two tabs and a second account on an isolated deployment. Compare 1440 and
   320 touch in both themes with unread plus running, unread plus pending approval,
   no process evidence, and a reply beyond the viewport. Test focus, menus and
   scrolling. Confirm a pre-existing account starts clear. Record actual rollout SHA,
   health and user-visible native and local results before closing this part of #2410.
