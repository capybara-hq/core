# Account-scoped invalidation stream

Date: 2026-12-04. Status: approved by the maintainer's coordinator on 2026-12-04, with the
changes folded in below. Issue: [#1336](https://github.com/capybara-hq/core/issues/1336),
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

A hint is **kind only**: `{ "kind": "inbox" | "requests" | "capabilities" | "platform-inbox" }`.
It carries no ids, counts, names or org ids, so a hint cannot reveal another org's existence or
anything about an entry. The org is implied by the topic on the bus and by the stream's own
`:orgId`. The hint schema is a strict zod object: any extra field is rejected when the kernel
publishes and when the client parses a frame, and a schema test pins this.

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
| `platform-caps` | all member streams of every org | a deployment-wide capability change with no affected-org set: a platform model disable, a platform skill or agent template scope change or disable, a platform extension enable or disable, a deployment extension config change |
| `platform-admins` | super admin streams | platform notices, deployment-stage requests and decisions |

A role topic is published once per role value (`member`, `admin`, `owner`). A stream subscribes to
every role topic at or below its member's role, so the writer never expands a role into accounts.
Guests get only their account topic. `org-caps`, `platform-caps` and the role topics start at
`member`.

**Topic names come only from server-side identity.** A stream builds its topics from the
authenticated principal's account id, the membership and role the kernel verified for `:orgId`,
and the principal's super admin flag. Nothing from the request goes into a topic name: no query,
header or body, and `:orgId` only after the membership check. A writer builds topics from the row
it holds. A test proves that a member cannot receive `org-role.<org>.admin` hints, whatever query
string, header or `Last-Event-ID` they send.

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
  set. A deployment-wide change that computes no affected-org set (a platform model disable, a
  platform skill or agent template scope change or disable, a platform extension enable or
  disable, a deployment extension config change) publishes `capabilities` once on
  `platform-caps`: the hint is kind-only, so nothing leaks to an org it does not concern, such
  writes are rare, and the web's 250 ms coalescing bounds the refetch burst. Guests do not
  subscribe, as with `org-caps`.
- **Platform notices:** `platform-notices.ts` publishes `platform-inbox`.

`automation_attention` is computed on read, has no writer, and stays on freshness.

## 5. The stream

`GET /api/v1/orgs/:orgId/me/stream` in `ApiModule`, built like `OrgUiStreams` (`ui/ui-stream.ts`):

- **Auth:** any org member, session cookie or Bearer token. Guests are included, but only their
  account topic carries hints for them.
- **Mid-stream revocation:** every `runtime.sseRecheckMs` the stream re-checks the credential
  (`credentialCheck`) and then the membership, role and account status, all in one recheck. Within
  one interval:
  - **Membership removed or account disabled:** `event: error {"code"}`, then the stream closes.
    Account disable is covered by the active-account check, as `credentialCheck` documents.
  - **Session revoked or token revoked or expired:** `event: error {"code": "auth.session_revoked" | "auth.required"}`,
    then the stream closes.
  - **Role downgraded:** the higher role topics are unsubscribed (admin → member drops
    `org-role.<org>.admin` and `.owner`). Super admin removal drops `platform-admins`.
  - **Role upgraded, guest to member included:** the newly allowed topics are subscribed (a guest
    gains `org-role.<org>.member`, `org-caps.<org>` and `platform-caps`). The stream sends one `capabilities`
    and one `inbox` hint so the client refetches what the new role sees.
  - **Super admin gained:** `platform-admins` is subscribed and the stream sends one
    `platform-inbox` hint, for the same reason.
- **Subscriptions:** `acct.<accountId>`, the role topics up to the member's role, `org-caps.<orgId>`
  and `platform-caps` for members and above, and `platform-admins` for a super admin. They are recomputed on each
  recheck as above.
- **Connection cap:** at most `runtime.meStreamMaxPerAccount` (default 8) concurrent `me/stream`
  connections per account on one replica, a replica-local resource limit like the replica's own
  connection set. When a new stream would exceed it, the replica closes that account's oldest
  stream with `event: closed {"reason": "superseded"}` and accepts the new one. A client that
  receives `superseded` does not reconnect until it next comes to the foreground, so two tabs
  cannot ping-pong. With one stream per browser per org (§6), the cap only bites on leaked or
  zombie connections. The field follows the adding-config conventions: a positive integer, hot,
  documented in `docs/config.md`, env `CAPYBARA_RUNTIME__ME_STREAM_MAX_PER_ACCOUNT`.
- **Existing streams ([#1362](https://github.com/capybara-hq/core/issues/1362)):** independent
  replica-local per-account caps use the same admission rule and terminal frame. The hot,
  positive-integer limits are `runtime.orgUiStreamMaxPerAccount` (8),
  `runtime.platformUiStreamMaxPerAccount` (8), and `runtime.conversationStreamMaxPerAccount`
  (16, allowing for a viewed conversation and its root). An organization switch or opening a
  different conversation still uses the same account's cap for that family. A connection starts
  counting after authorization, subscription and response headers. A lowered limit applies on
  the next admission for that account. The Web closes its EventSource on `superseded` and
  resumes on a visible `visibilitychange` or `pageshow`. UI subscribers refetch on reconnect
  and conversation subscribers resume from their saved event cursor.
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
  six HTTP/1.1 connections per origin, beside the conversation and UI streams. A deployment served
  over HTTP/2 multiplexes streams and doesn't need the sharing, but it is harmless there and is
  kept everywhere so the behaviour doesn't depend on the proxy.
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
  can open the same route with its Bearer token. That client belongs to the mobile line:
  [#1214](https://github.com/capybara-hq/core/issues/1214) and the
  [native mobile app design](2026-12-01-mobile-native-app-design.md). This note is its contract.

## 7. What does not change

- Durable notifications stay where they are: the push outbox (`cap-push-deliver`) and its recipient
  resolution, inbox rows, request rows and their read routes.
- No inbox content goes over the stream, and no stream frame passes through PG.
- The conversation and UI streams keep their routes and semantics. Folding the UI stream into this one
  was considered and rejected: it is opened only where extension UI is shown and has a different
  audience check.

## 8. Tests

- **Unit:**
  - the topic mapping for each writer row shape and the role-topic set per role;
  - the hint schema: kind-only, so a hint with any extra field (`orgId`, an id, a count) is
    rejected at publish and on parse;
  - topic construction takes only server-side identity, with no request input.
- **Integration (one app):**
  - a member's stream receives `requests` when an admin decides their request, and an admin's
    stream receives it when a member asks;
  - a member gets no admin-role hints;
  - a member of org B receives nothing from org A;
  - a guest receives only their account topic;
  - forged input (query, headers, `Last-Event-ID`) never subscribes a member to the admin role
    topic;
  - within one recheck interval:
    - membership removal closes the stream;
    - account disable closes it;
    - session revocation closes it, and so does token revocation;
    - a role downgrade drops the admin topic;
    - a guest-to-member transition gains the member and caps topics, with the refetch hints;
  - the cap: the 9th stream supersedes the oldest, and the oldest gets `superseded`;
  - a rolled-back write publishes nothing, and losing a hint is harmless because the client
    refetches on reconnect.
- **Dual-replica (`container`):** a write on replica A reaches a stream held on replica B.
- **Web:**
  - the hook invalidates exactly the §3 keys for each kind and coalesces a burst;
  - polling stops while connected and resumes on disconnect;
  - refetch on reconnect;
  - a `superseded` close does not reconnect until foreground;
  - one tab holds the stream while another receives the relayed hints, with BroadcastChannel and
    Web Locks faked in jsdom, plus the per-tab fallback.
- **e2e:** an admin approves in one browser context and the member's picker in another updates
  without a reload. This extends `ask-to-turn-on.spec.ts`.

## 9. Implementation tasks

1. **Kernel service and stream:**
   - `InvalidationHints` and the topic helpers;
   - the `me/stream` route and its stream class, with the recheck and resubscribe and the cap;
   - `runtime.meStreamMaxPerAccount`, and reuse of `sseHeartbeatMs` and `sseRecheckMs`;
   - the exclusion entry;
   - the unit and integration tests.
2. **Publishers:** the chokepoints in §4, with an integration test per family and the dual-replica
   test.
3. **Web:** the shared stream (Web Locks + BroadcastChannel), `useInvalidationStream` in the
   shell, polling while connected, and the web tests and e2e.

Tasks 1 and 3 can run in parallel once the hint and route shapes are fixed. Task 2 needs task 1.

## AGENTS.md rules touched

- **Multi-replica discipline:** "`afterCommit` is only for hints whose loss is harmless" is applied as
  written. The hints are kind-only and travel over the Redis bus, rollback publishes nothing, and
  the clients refetch on connect. The per-account cap is replica-local resource accounting, not
  shared state. No rule text changes.
- **Config:** a new `runtime.meStreamMaxPerAccount` field, following the existing conventions. No
  rule text changes.
- **Web UI** gains one sentence: "Inbox, request and capability queries also refresh from the
  account invalidation stream (`useInvalidationStream`, one per browser per org); they stay `live`
  as the fallback."
- **Platform tool:** the new stream route takes an exclusion with a reason, as the existing streams
  do. No rule text changes.
- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
