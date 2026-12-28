# Unread replies in the location sidebar

Part of #2410. This implements the unread rule in the
[location sidebar](2026-12-27-location-sidebar.md). A dot means the owner has a newer
committed reply than the last reply they saw. Keep the dot independent of process
evidence, run state and requests awaiting a decision. Opening a location, sending a
message or answering a request does not by itself read a reply.

## Which output counts

The Web reply boundary in Thread.tsx is a committed, non-narration prose entry with
nonblank text. Match that boundary at the source and cover both folds in tests.

- For a native chat use assistant_message with nonblank joined text and no tool_call
  block. Ignore thinking-only content, tool narration, hidden child output and run
  bookkeeping. A thinking block alongside an answer does not suppress that answer.
- For a visible external conversation use the committed assistant external_message
  with nonblank text. Use the committed event sequence even when the draft and the
  final message share the same rendering key. Ignore deltas, notices and activities.
- Do not classify by matching phrases, parsing rendered Markdown, treating a turn end
  as a reply or comparing last_seq to a general visit time. A run can produce no
  answer. A later failure does not erase a reply already shown to the owner.
- Apply only to interactive owner conversations. Replays, evaluation seeds, imports
  of historical logs and copies of older events must not initialize unread history.
  Do not manufacture a new assistant event to mark output read.

## Ordered state

Coordinator decision. Use a sparse owner projection with org, conversation, owner,
latest reply sequence and acknowledged sequence. The key includes all three identities.
Use the event sequence's storage type. Require positive latest and an acknowledgement
between zero and latest. Remove the row on hard deletion with the parent. A changed
owner must never inherit the previous owner's data. No body text, device ID, activity
timestamps or additional message copies belong here.

No backfill. Missing rows mean no known unread output. Only newly inserted qualifying
events from the live append transaction can advance latest. Under the existing
conversation lock take the highest qualifying inserted sequence in the batch. A retry
of an existing idempotency key has no effect. Upsert once per qualifying batch,
preserve the acknowledgement and never decrease latest. Rollback must undo both writes.
An old replica still writing during rollout can omit a dot. Finish upgrading writers
before accepting the feature. Never reconstruct missing positions from the last event.

On the existing owner lists, batch the projection over the returned identities under
the same org, account and visibility constraints as the list. Include the unread
boolean on first and subsequent pages for both native and local conversations. No
per-row queries, changes to group counts, ordering or pagination. Keep the indicator
in the title slot already prepared in #2656. Do not substitute a pending icon or
derive a process state. The indicator is private to the owner and has an accessible
label. Archiving is independent of reading.

## Acknowledgement

Use POST /api/v1/orgs/:orgId/conversations/:id/read-position with a strict body
containing one positive safe integer seq. Require the interactive owner's session,
current membership and access to this conversation, including the same visibility
rules as the conversation read. No viewer, share, API token, plugin, model or delegated
caller can mark another person's output read. Classify this route as an interactive
UI receipt in the platform operation exclusions with the reason recorded in code.
The caller never supplies the account or org in the body.

Serialize with the append under the same lock order. Only update a matching owner's
row where latest equals the submitted sequence and the acknowledged value is smaller.
An old tab cannot clear a newer reply, even if a new reply committed while an older
acknowledgement was in flight. Missing, stale, repeated and future positions are
no-ops after access checks. Return the same empty success for these cases and a real
advance. Never blindly clear the client dot on success. Refresh the affected owner
view from the authoritative list. Use a content-free owner invalidation after commit
on actual transitions, with the usual reconnect and foreground reread for missed
hints. Do not touch conversations.updated_at, last_seq, history, drafts, mode or grants.

## Refreshing an expanded location

A receipt can arrive from a second tab while the owner has a menu open on a later
page. Replacing the list with just its first page unmounts that menu, even if all
the same conversations come back. Use the account-only `conversation-read` hint
for an actual read advance. The frame carries only its kind. Keep new replies
and access changes on their existing invalidation paths. A batch containing a
stronger invalidation must retain the stronger behavior.

A local receipt success and an isolated read hint both require a fresh list read.
While the continuation is pending, preserve the mounted rows, scroll position
and menu focus only for a bounded refresh of the same owner and view. Revalidate
every expanded page. A changed cursor, membership, access, pending decision or
identity must invalidate the old view. Do not extend a process observation's
lifetime. Abandon retained pages on failure or supersession and ignore late
responses from retired reads. A receipt must never downgrade a concurrent
permission refresh. Normal reconnect and foreground checks retain their usual
visibility rules.

## What the owner saw

Carry the committed sequence explicitly through both timeline folds into the rendered
reply. Never infer it from the entry key, the route or the latest list value. Observe
the end of the rendered reply in the active conversation scroll area. Only report it
when the end is actually visible in the foreground, with the correct account, org,
route and conversation still mounted and the reply unobscured by another view.
This lets a reply taller than the viewport become read when the owner reaches its end.
No new button or layout change. A tab with no reliable visibility evidence leaves
the dot in place. Recheck visibility after foreground return, drawer closure, draft
replacement, virtualized remount and user scrolling.

Coalesce by complete owner and conversation identity. At most one write in flight
and one greatest actually seen pending sequence per mounted conversation. Discard
work on identity changes. A failed receipt must remain eligible on a later visible
visit without an automatic retry loop. A hidden response arriving after navigation
cannot change the new view. Never acknowledge from route prefetch, a sidebar hover,
a push preview, a background tab, a search snippet or a closed drawer.

## AGENTS.md rules touched

- Forward migration, forced org RLS and owner checks on every read and write. Keep
  transactional lock order and use the existing notification path for harmless hints.
- Preserve the append-only log, replay inputs and device authorization. No new
  model-visible event or new operation for the model.
- Use a controller DTO and platform coverage. Web consumes HTTP only, uses the query
  cache and useAppMutation, and shares the existing bilingual design component.
- Test concurrent replicas, actual visibility on desktop and touch, no historical
  backlog, and no list ordering, focus or scroll regressions.
- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
