# Account-scoped invalidation stream

Date: 2026-12-04. Status: proposal for review. Issue: [#1336](https://github.com/capybara-hq/core/issues/1336),
scheduled right after Batch 5 Part B ([org-usable plan](../plans/2026-12-02-org-usable.md)).

## 1. Why

Inbox entries and request state reach the web only through query freshness. The inbox, the inbox
count and, since Part B, the capability pickers (models, connectors, components) are `live`
queries: 30 s stale, refetched on mount, focus and route change. The shell also polls the inbox
count every 30 s (`components/shell/nav.tsx`), and so does the desktop shell
(`lib/use-shell-notifications.ts`). An admin's decision, a new approval or a plugin's inbox item
shows up on the next refetch, up to 30 s late, while every open tab keeps polling.

The kernel has no push path for this. Its SSE endpoints are the conversation stream
(`runtime/stream.controller.ts`), the org UI stream (`ui/views.controller.ts`) and the platform UI
stream (`ui/admin-ui.controller.ts`). None of the inbox writers publish anything. The
mobile push pipeline (`packages/kernel/src/push/`) resolves recipients in a worker job through the
outbox. That is right for durable notifications, but too heavy and too late for "refetch now".

## 2. The rule

The kernel publishes a **content-free invalidation hint** after the commit of every write that
changes what someone's inbox, requests or capabilities show. A per-account SSE stream delivers the
hints addressed to that account, and the web invalidates the matching query keys. A hint carries
no inbox content and no names, so losing one is harmless: the existing freshness still converges.
That makes `afterCommit` the right tool (AGENTS.md: "`afterCommit` is only for hints whose loss is
harmless"). There is no outbox row and no replay.

## 3. Hints and topics

A hint is `{ "kind": "inbox" | "requests" | "capabilities", "orgId": "<id>" }`, or
`{ "kind": "platform-inbox" }` for the super admin inbox.

| Kind | Web keys invalidated |
| --- | --- |
| `inbox` | `org(orgId).inbox()`, `org(orgId).inboxCount()` |
| `requests` | the `inbox` keys plus `catalog()`, `componentsAll()`, `connectors()`, `models()`, `modelsCatalog()`, `agentTemplates()` (the request fields ride on these reads) |
| `capabilities` | `catalog()`, `componentsAll()`, `connectors()`, `models()`, `modelsCatalog()`, `agentTemplates()`, the org extension list |
| `platform-inbox` | `adminInbox()`, `adminInboxCount()`, `deployment().catalogRequests()` |

The kernel bus (`ctx/bus.ts`, Redis pub/sub, channel `cap:kernel:<topic>`) carries hints on four
topic families. Recipients are decided **at publish time from the row the writer already holds**.
The writer resolves no member lists and runs no extra queries.

| Topic | Who listens | Used when |
| --- | --- | --- |
| `acct.<accountId>` | that account's streams | the row names a person: a request's requester and followers, an approval's `requested_for`, a personal `inbox_items` row's account, an automation offer's person |
| `org-role.<orgId>.<role>` | streams of members of that org at or above `role` | the entry is addressed by role: pending catalog and connector-setup requests and org notices (`admin`), approvals with an `approver_role`, skill changes (`admin`) |
| `org-caps.<orgId>` | all member streams of the org | committed org intent changed: plugin, component, extension, model or connector switches and scope changes that reach the org |
| `platform-admins` | super admin streams | platform notices, deployment-stage requests and decisions |

A role topic is published once per role value (`member`, `admin`, `owner`). A stream subscribes to
every role topic at or below its member's role, so the writer never expands a role into accounts.

## 4. Publishers

Each publisher is one `afterCommit(() => hints.publish(...))` call at an existing chokepoint. A new
`InvalidationHints` kernel service wraps `KERNEL_BUS` and logs publish failures without throwing
(the `event-log.ts` `publishChanged` pattern). The chokepoints:

- **Catalog requests:** the inserts in `requests.service.ts` (`writeItemRequest`,
  `writeNetworkRequest`, `writeEnableRequest`, `writeImportRequest`) and
  `pending-connector-requests.ts` publish `requests` to the admin role topic, and to the requester
  for their own pending state. `writeDecision`, dismiss, `settleRequestRows` and
  `cancelEnableWhere` publish `requests` to the requester and followers of each affected row, plus
  the admin role topic. Every settle and cancel path (`settleEnableRequests`, the
  `cancelEnableRequestsOf*` functions, `reconcileEnableRequestsOf`, `request-rules.ts`) goes through
  these two, so no other caller needs a hook. A deployment-stage request also publishes
  `platform-inbox`.
- **Tool approvals:** the inserts and decisions in `tools/approvals.service.ts` publish `inbox` to
  `requested_for` or to the approver role topic.
- **Personal inbox items:** `InboxItemsService.post`, resolve, close and dismiss publish `inbox` to
  the item's account. Plugins (`ctx.inbox`), automations, external conversations and durable effects
  all go through it.
- **Org notices and skill changes:** `addOrgNotice` and the skill change writers publish `inbox` to
  the admin role topic.
- **Automation offers:** `acceptance.ts` publishes `inbox` to the offered person.
- **Org intent:** the existing in-process `catalog.org-intent-changed` emit (already `afterCommit`,
  `catalog.service.ts`, `scope-writer.ts`) and the extension, model and connector switch writers
  publish `capabilities` on `org-caps.<orgId>`. A deployment-wide scope change publishes one hint
  per affected org from the set the writer already computed, capped at the existing org candidate
  set.
- **Platform notices:** `platform-notices.ts` publishes `platform-inbox`.

`automation_attention` is computed on read, has no writer, and stays on freshness.

## 5. The stream

`GET /api/v1/orgs/:orgId/me/stream` in `ApiModule`, built like `OrgUiStreams` (`ui/ui-stream.ts`):

- **Auth:** any org member, session cookie or Bearer token. Guests are included, but only their
  account topic carries hints for them. The stream re-checks the credential, membership and role
  every `runtime.sseRecheckMs` via `credentialCheck`. A changed role swaps its role topic
  subscriptions. A lost membership sends `event: error {"code"}` and closes the stream.
- **Subscriptions:** `acct.<accountId>`, the role topics up to the member's role, `org-caps.<orgId>`,
  and `platform-admins` for a super admin. Hints carrying another `orgId` are dropped, except
  `platform-inbox`.
- **Frames:** `event: hint`, data the hint JSON. The ping comes every `runtime.sseHeartbeatMs`. A 64 KiB
  backlog cap is enough because hints are tiny, and a client over the cap is closed and reconnects.
  Shutdown closes the streams through the existing `closeAll`.
- **No replay:** the client refetches its `live` keys on open and on every reconnect (the
  `openUiStream` `onReconnect` pattern), so a hint missed while disconnected costs nothing.
- **Platform tool:** a streaming transport like the other two, so the route gets a
  `platform/exclusions.ts` entry with the reason "Server-sent event stream of inbox and request
  invalidations".

State stays in Redis pub/sub. A replica holds only its own connections' subscriptions and timers,
exactly as the existing streams do. Any replica's write reaches every replica's streams.

## 6. Web

- **One stream per browser per org:** a tab takes the Web Locks lock `cap-me-stream-<orgId>`. The
  holder opens the `EventSource` and relays hints to the other tabs over a `BroadcastChannel` of the
  same name. If the holder closes, the lock passes to another tab. Where Web Locks or
  `BroadcastChannel` are missing, each tab opens its own stream. This keeps the shell to one of the
  six HTTP/1.1 connections per origin, beside the conversation and UI streams.
- **Invalidation:** a `useInvalidationStream()` hook in the app shell maps each hint kind to the
  key set in §3 and calls `invalidateQueries` (only active queries refetch). It coalesces bursts
  in one 250 ms window, because a scope change can emit many hints. The existing `enableAskKeys`
  and `inboxChangeKeys` sets are reused.
- **Polling while connected:** the 30 s inbox-count interval in the nav and the desktop shell stops
  while the stream is open and resumes when it drops. The `live` freshness class stays as the
  fallback.
- **Foreground:** after `visibilitychange` / `pageshow` / `online` the stream reopens, as in
  `onForeground` in `lib/stream.ts`, and refetches.
- **Shells:** the desktop app loads the web app, so it gets this for free. The native mobile inbox
  can open the same route with its Bearer token; that client is the mobile line's work, not this
  one.

## 7. What does not change

- Durable notifications stay where they are: the push outbox (`cap-push-deliver`) and its recipient
  resolution, inbox rows, request rows and their read routes.
- No inbox content goes over the stream, and no stream frame passes through PG.
- The conversation and UI streams keep their routes and semantics. Folding the UI stream into this one
  was considered and rejected: it is opened only where extension UI is shown and has a different
  audience check.
- There is no new connection cap. The existing streams have none either, and the one-stream-per-browser
  rule bounds the count in practice. If one is needed later, it is a Redis counter keyed by account.

## 8. Tests

- **Unit:** the topic mapping for each writer row shape, the role-topic set per role, and hint
  validation.
- **Integration (one app):**
  - a member's stream receives `requests` when an admin decides their request, and an admin's
    stream receives it when a member asks;
  - a member gets no admin-role hints;
  - a member of org B receives nothing from org A;
  - a guest receives only their account topic;
  - a role change swaps the subscriptions on the next re-check;
  - a lost membership closes the stream with `event: error`;
  - a rolled-back write publishes nothing.
- **Dual-replica (`container`):** a write on replica A reaches a stream held on replica B.
- **Web:** the hook invalidates exactly the §3 keys for each kind and coalesces a burst; polling
  stops while connected and resumes on disconnect; refetch on reconnect; and one tab holds the
  stream while another receives the relayed hints (BroadcastChannel and Web Locks faked in jsdom).
- **e2e:** an admin approves in one browser context and the member's picker in another updates
  without a reload. This extends `ask-to-turn-on.spec.ts`.

## 9. Implementation tasks

1. **Kernel service and stream:** `InvalidationHints`, the topic helpers, the `me/stream` route and its
   stream class, the exclusion entry, config reuse (`sseHeartbeatMs`, `sseRecheckMs`), plus the unit
   and integration tests.
2. **Publishers:** the chokepoints in §4, with an integration test per family and the dual-replica
   test.
3. **Web:** the shared stream (Web Locks + BroadcastChannel), `useInvalidationStream` in the
   shell, polling while connected, and the web tests and e2e.

Tasks 1 and 3 can run in parallel once the hint and route shapes are fixed. Task 2 needs task 1.

## AGENTS.md rules touched

- **Multi-replica discipline:** "`afterCommit` is only for hints whose loss is harmless" is applied as
  written. The hints are content-free and the clients refetch on connect. No rule text changes.
- **Web UI** gains one sentence: "Inbox, request and capability queries also refresh from the
  account invalidation stream (`useInvalidationStream`, one per browser per org); they stay `live`
  as the fallback."
- **Platform tool:** the new stream route takes an exclusion with a reason, as the existing streams
  do. No rule text changes.
- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
