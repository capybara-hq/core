# Conversation sidebar on the account invalidation stream

Date: 2026-12-05. Status: draft for maintainer review. Issue:
[#1434](https://github.com/capybara-hq/core/issues/1434) (Wave A). This is the sidebar part that
remains of finding `no-member-event-stream` from the 2026-11-30 design review. The inbox part
was closed by [#1336](https://github.com/capybara-hq/core/issues/1336) (#1361 #1363 #1364 #1366).
It builds on the
[account invalidation stream spec](2026-12-04-account-invalidation-stream-design.md).

## 1. Why

The sidebar polls every 30 s even while the account stream is connected.

- `GROUPS_POLL_MS = 30_000` in
  [`components/shell/conversations.tsx`](../../../apps/web/src/components/shell/conversations.tsx)
  drives two queries:
  - `useConversationGroups`: `conversationGroupsQuery`, key `conversationGroups(view)`, reading
    `GET …/conversations/groups`.
  - The compact drawer's `useDrawerRecent`: `drawerRecentQuery`, key `conversationList("recent")`,
    reading `GET …/conversations?limit=30`.
- Both refetch whatever the stream's state. Only the inbox-count polls pause while it is connected
  (`nav.tsx`).
- No conversation or agent writer publishes an account hint. Rename, archive and delete do call
  `EventLog.publishChanged`, but that goes to the conversation's own topic (`conv.<id>`), which only
  an open conversation page hears.
- So another tab or device of the same person sees a new conversation, a generated title, an
  archive or a finished run up to 30 s late. Every hidden window polls forever.

## 2. What the sidebar shows, and who sees it

`ConversationsService.listGroups`
([`conversations/conversations.service.ts`](../../../packages/kernel/src/conversations/conversations.service.ts),
behind `GET /conversations/groups`) returns:

- **Groups:** by agent (its name and avatar) or by external target (its label).
- **Rows:** title, `archivedAt`, project, `external_state`, and `activity` (running / waiting),
  which is computed from the latest `runs` row.
- **Order:** by `updated_at`, which every event append moves (`EventLog.write`), except for the
  events of an idle compact run.
- **Archived count.**

**Audience.** A conversation is listed only for its owner, `conversations.account_id`, and only
while its agent is live and visible to them (`visibleTo`). Kind `subagent` and `eval`
conversations are never listed. `account_id` never changes.

**Pin, unread and shared/collab membership do not exist today.** There is no column or table for
them, and no conversation has a second viewer. They are out of scope. Section 4 states the rule
their writers follow when they land.

## 3. Decision

A fifth hint kind, `conversations`, joins `HINT_KINDS` (`invalidation/hints.ts`). It means
"something your conversation sidebar shows changed". It is content-free: the payload is still
`{ kind }` only.

- **Publish** through `InvalidationHints.publishAfterCommit(topics, { kind: "conversations" })`.
  Inside a transaction it runs once per kind after the commit, and a rollback publishes nothing.
  Outside one it publishes at once. This is a hint whose loss is harmless: the web refetches on every
  (re)connect.
- **Audience:**
  - A conversation's change goes to `acct.<account_id>`, its owner, taken from the row the writer
    already holds. The writer runs no extra query.
  - An agent-level change (name, avatar, visibility, members, deletion, owner) can change the groups
    of every member who has a conversation with that agent. Finding them would take a query, so it
    goes to `org-role.<orgId>.member`, which every member and above subscribes to. These writes are
    rare admin actions, so an org-wide refetch is cheap.
- **New helper** in `invalidation/audiences.ts`: `publishConversations(hints, accountIds)` and
  `publishOrgConversations(hints, orgId)`, beside `publishAccountInbox`.

## 4. Writers

Each row is one chokepoint, so the many callers above it publish through it.

| Change | Chokepoint | Topic |
|---|---|---|
| Create: web, IM channel, automation, external | `ConversationsService.create` / `createIn`; `ExternalConversationsService.createIn` (`conversations/external/external-conversations.service.ts`). `channels/inbound.ts` and `automations/fire.ts` reach these. | owner |
| Removed in a thread race (an empty conversation) | `channels/inbound.ts`, `channels/threads.ts` | owner |
| Rename | `ConversationsService.rename` | owner |
| Generated title | `TitleGenerator.writeResult` (`conversations/titles.ts`) | owner |
| Archive / unarchive | `ConversationsService.setArchived`; the auto-unarchive in `postUserMessage` and in `appendQueuedIn` (`conversations/queue.ts`) | owner |
| Delete (person, erasure, retention) | `ConversationsService.markDeleted` | owner |
| Activity and order | The run lifecycle: run insert (`RunQueue`, the `insertRunIn` helper of the run state events spec), `running` (`run-worker.ts`, where `run_started` is written), `waiting` (`runtime/waits.ts`), every terminal end (`RunFinish.finishIn`). Only for kinds that list, so not `subagent` and not `eval`. | owner |
| External state | `ExternalConversationsService.setStateIn` / `dropIn` | owner |
| Device binding | `ConversationDevices.bind` (`devices/conversation-devices.ts`) | owner |
| Agent name, visibility, current version | `AgentsService.update` | org members |
| Agent members | `AgentsService.setMembers` | org members |
| Agent avatar | `AgentProfileService.updateIn` | org members |
| Agent deletion, owner reassignment | `AgentsService.softDeleteLocked`, `reassignOwnerLocked`, `orgs/offboarding.ts` | org members |

Not hinted, and why:

- **Event appends inside a run** (tool calls, assistant messages) move `updated_at` but not the
  group a conversation sits in or its activity. The run's own start already moved it to the top.
  Hinting each append would mean dozens of hints a minute per running conversation. The order
  catches up at the next run transition.
- **The hard purge of deleted rows** (`retention/purge-batch.ts`): the rows already left the list
  when they were marked deleted.
- **Fields the list does not show:** `selection`, `queue_paused`, `permission_profile`, title
  attempts, `tree_stopped_at`.
- **A conversation-target extension turned on or off.** The org intent change already publishes
  `capabilities` on `org-caps`. The web adds the groups keys to `capabilities` instead of the kernel
  publishing twice.

**Rule for later writers.** Pin, unread, sharing and anything else the sidebar comes to show
publishes `conversations` to every account whose list it changes. The audience comes from the row
the writer holds.

## 5. Rate and coalescing

- Kernel: per-transaction coalescing, as for every kind (one publish per kind per commit). There is
  no cross-request throttle. That would need shared state, and the rates below do not justify it.
- Expected rate per account:
  - About three to four hints per run: queued, started, possibly waiting, ended.
  - Plus one per title, create, archive or delete.
  - A person with ten automation runs in parallel stays under one hint a second on average.
- Web: hints already coalesce over `HINT_COALESCE_MS` (250 ms). `conversations` adds a floor of one
  groups refetch per 2 s, with a trailing refetch so the last hint is never lost. The groups query is
  the heaviest live read (a CTE over conversations and runs), and the sidebar is always mounted, so
  `invalidateQueries` always refetches it. A refetch already in flight is not cancelled
  (`cancelRefetch: false`).

## 6. Web

- `hintKeys()` (`components/shell/use-invalidation-stream.ts`):
  - `conversations` maps to the `conversationGroups` prefix (every view) and to
    `conversationList("recent")`.
  - `capabilities` gains the same keys.
- The "More" pages (`conversationGroupsMore`) are not invalidated. They are merged into each fresh
  first page by `mergeRefresh`, as on a poll today.
- `AppFrame` passes the stream's `connected` state as `live`, as it does to the inbox counts. Both
  queries become `refetchInterval: live ? false : GROUPS_POLL_MS`. They keep `live` freshness as the
  fallback. A reconnect invalidates every hint key once, as today, which covers hints missed while
  disconnected.
- A tab's own mutations keep their `useAppMutation` invalidation. The hint reaches the other tabs and
  devices, and a duplicate refetch in the acting tab is coalesced away.
- **Desktop shell notifications** (`lib/use-shell-notifications.ts`) are not in this spec. They
  follow the inbox hint (#1366).

## 7. Multi-replica

- Hints go over the Redis bus (`KERNEL_BUS`) after the commit, so a writer on one replica reaches a
  stream on any replica.
- `rename` and `setArchived` are single statements outside a transaction, so their hint publishes
  right after the statement, which is after its commit.
- No state lives in process memory. The web's 2 s floor is per browser: one stream per browser per
  org, behind the Web Locks leader.

## 8. Tests

- `test/invalidation/hints.unit.test.ts`: `conversations` is a valid kind. A payload with any other
  field is still rejected.
- Kernel integration, `test/invalidation/conversation-hints.test.ts` (one app, a recording bus):
  - One case per chokepoint in section 4. Each case checks the publish on the right topic after the
    commit.
  - A rollback publishes nothing.
  - An event append inside a run publishes nothing.
  - A sub-agent's run publishes nothing.
  - Another account in the org gets no `conversations` hint for someone else's conversation.
- `me-stream.dual.test.ts`: a rename on replica A reaches the owner's stream on replica B as
  `event: hint` `{"kind":"conversations"}`.
- Web: `apps/web/test/me-stream.test.tsx`:
  - The `conversations` hint invalidates the groups and drawer keys.
  - The 2 s floor collapses a burst into one refetch, followed by a trailing one.
  - The sidebar does not poll while connected, and polls again after a drop.

## 9. Open questions

1. **Agent changes org-wide.** Is the member-role topic acceptable for agent edits, or should the
   writer find the accounts with conversations on that agent (one indexed query) and hint only
   them?
2. **Order within a run.** Is it acceptable that the order of conversations that are running at the
   same time catches up only at run transitions (section 4)?
3. **The 2 s floor.** Should it be a config value, or is a constant in the web enough?

## AGENTS.md rules touched

- **Web UI:** the stream sentence grows to cover the sidebar: "Inbox, request, capability and
  conversation sidebar queries also refresh from the account invalidation stream
  (`useInvalidationStream`, one per browser per org); they stay `live` as the fallback."
- **Multi-replica discipline:** applied as written. The hints are kind-only, published after the
  commit, and harmless to lose. No rule text changes.
- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
