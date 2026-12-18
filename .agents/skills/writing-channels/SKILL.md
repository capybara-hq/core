---
name: writing-channels
description: 'Use when changing the kernel side of channel@1 / identity-source@1 / directory@1 (packages/kernel/src/channels, the SSO login flow, directory sync) or their SDK contracts: the identity key PLUGIN:TENANT, the inbound conventions the kernel relies on (messageId / threadId / tenantId, the stripped bot @, commands and skill invocations, ack only after onEvent resolves, card_action and card re-authorization), webhook inbound (the gateway route, dedupe, channel.webhook_retry, webhookBaseUrl), setup guides and checks, the gateway role, leader election and fair sharing (shareSlack), durable inbound / outbound queues, ChannelSendError and features, the card spec (validateChannelCard, renderCardAsText), sub-agent cards, the identity-source checks (state, nonce, PKCE, source), the directory sync guards, kernel tests with fake-im, startFakeChannelServer / startFakeSlack / startFakeLark / startFakeTelegram and dual-replica. To write a channel extension (slack, lark) see writing-channels in capybara-hq/plugins.'
---

# Channels, login and directory: the kernel side

This skill covers what core owns: the three contracts as the kernel relies on them, the gateway role, leader election and sharing, durable inbound / outbound queues, dedupe and card re-authorization, the webhook route, the identity-source login flow and the directory sync guards, plus the fake platforms (`startFakeSlack`, `startFakeLark`, `startFakeTelegram`, `startFakeChannelServer`) and the `fake-im` extension in `@capybara-hq/testing` that test them. **Writing a channel, login or directory extension** (reconnection loops, native rich text and escaping, button encoding, platform-specific rules, README, its tests and the checklist) is in [writing-channels in capybara-hq/plugins](https://github.com/capybara-hq/plugins/tree/main/.agents/skills/writing-channels).

An IM platform is usually provided by one extension offering all three extension points, and the three share **the same identity key**:

| Extension point | Contract | Config level | Enabled per org |
|---|---|---|---|
| `channel@1` (bot) | `packages/plugin-sdk/src/channel.ts`, cards in `cards.ts` | one per **channel connection** (`connectionSchema`, created by an org admin under "Channels" in the web app) | yes (`orgScoped`) |
| `identity-source@1` (web login) | `identity.ts` | **deployment-level** (`config.deployment`, turned on in the kernel setting `loginSources`) | no (Ruling P1) |
| `directory@1` (directory sync) | `directory.ts` | **effective config** (org copy of overridable fields) | yes (`orgScoped`) |

For the extension host (manifest, two-level config, the multi-replica prohibitions, permission approval) see `.agents/skills/writing-extensions`.

Implementations:

- `packages/testing/fixtures/extensions/fake-im`: the minimal shape of all three points plus a tool (connects to `startFakeChannelServer`); core's kernel tests run on it and on the small fixtures `packages/kernel/test/fixtures/plugins/chan-*` / `dir-*`.
- The official [`slack`](https://github.com/capybara-hq/plugins/tree/main/plugins/slack) (Socket Mode, Block Kit, Sign in with Slack, `users.list` directory) and [`lark`](https://github.com/capybara-hq/plugins/tree/main/plugins/lark) (the Lark long connection, JSON 2.0 cards, OAuth + PKCE, a directory traversed by department) plugins in capybara-hq/plugins. A kernel change that alters what an extension receives or must answer needs their tests run there too.

## Identity key (look at this first)

- `identities.source` = `"<plugin name>:<tenant id>"`, `external_id` = the platform user id. Login, channel inbound and directory must all derive **the same** key, so one person maps to exactly one identity row and one account (Slack: `slack:<team id>` + `U…`; Lark: `lark:<tenant_key>` + `open_id`).
- The tenant definition must be consistent in all three places: the `tenantId` returned by `verify`, the inbound `sender.tenantId`, `ExternalIdentity.tenantId`, `DirectoryMember.tenantId`. Slack uses the team id (under Enterprise Grid it is the workspace team, **not** the enterprise `E…`, otherwise the same person is split into two rows); Lark uses `tenant_key`.
- For platforms whose user ids differ per app (Lark's `open_id`): login, bot and directory must be the same app, and the extension should check this automatically as far as possible (see the `lark` plugin's README).

## `channel@1`

```ts
interface Channel {
  connectionSchema: ZodTypeAny;            // use secret() for secret fields
  features: { cards: boolean; edit: boolean; threads: boolean; progress?: boolean; minEditIntervalMs?: number };
  verify(args): Promise<{ botUserId; botName; tenantId }>;
  connect(args: ChannelConnectArgs): Promise<void>;   // long connection loop
  send(args: ChannelSendArgs): Promise<{ messageId: string }>;
  update(args: ChannelSendArgs & { messageId: string }): Promise<void>;
  sendFile?(args: ChannelSendFileArgs): Promise<{ messageId?: string }>;   // optional, see below
}
```

`features` also carries `files?: { maxBytes; imageMaxBytes? }`, present iff `sendFile` is implemented.
`features.progress`: the plugin renders the `progress` card natively; without it the kernel sends
the progress card as `renderCardAsText` text and edits that text in place (`progressCardMessage`
in `features.ts`), so a plugin without a `progress` branch never receives the card.

### Setup guides, checks and drift (spec `2026-11-09-setup-guides-v2-design.md`)

A channel plugin may ship one `channel-connection` guide (writing-plugins: `setupGuides`,
`guides/<id>.md`): modes `long_connection` / `webhook` (`::: mode` sections), audience admin only
(`channels.manage`), variables `webhookUrl`, `signInCallbackUrl`, `connectionName` plus the common
ones (§6.3). 新建渠道 renders it with the name typed so far and no target (the check rows are one
line "each check can run once you save", and everything after the document's last top-level `---`
is reference material shown only once saved); its mode switch is the connection's inbound mode,
sent as `inboundMode` on create. The channel detail renders it for the connection in its stored
`inbound_mode`, with live check rows. `GET channels/schema/:plugin` carries `guide: { itemId, guideId } | null`; the
connection views carry `setupGuide` and `guideDrift` (`PluginGuides.connectionStates`).

- **Checks** (§10): the plugin's own (`ctx.setup.check`, `place: "channel-connection"`; the target
  carries the connection config as `verify` / `connect` get it, writing-extensions) and the
  kernel's `capybara:public-url`, `capybara:webhook-public` (`channels.webhookBaseUrl` set and
  https), `capybara:webhook-received` (the seen marker below, within 7 days) and
  `capybara:connection-active` (`status` active with a `bot_user_id` and no `last_error`; a
  recorded `last_error` is redacted again by the connection's secrets, cut to 200 characters and
  validated, else a generic reason).
- **Drift** (§11): `channel_connections.guide_ack` records `{ guideId, version, hash, mode }` of the
  guide the connection was set up with: on create (the default mode), on a PATCH that switches
  `inboundMode` only when there is no ack or the ack shows no drift (**a mode switch never clears
  drift**), and by `POST channels/:id/guide-ack { hash }` (409 `channel.guide_changed` when the
  hash shown is no longer current). Drift = an ack exists, the plugin's current guide has its id,
  and the v2 hash (code blocks and check lines only) for the ack's mode differs. No ack, no notice.
  Migration 0106 cleared every v1 ack (a v1 hash can never equal a v2 one). The ack route is a
  `human-only` Platform exclusion; all state is in PG.

### Conventions for inbound events (`InboundEvent`)

- **`messageId` is unique and stable within the connection** (the same when the platform redelivers): the kernel dedups by it. Slack uses `<channel>:<ts>`, Lark uses `message_id`.
- **In a group chat, `target.threadId` = the `messageId` of the thread's root message** (exactly the same string as the `messageId` when the root message came in), not some other thread id of the platform (for Lark it is the `om_…` of `root_id`, not the `omt_…` of `thread_id`). When the message is not in a thread, don't include `threadId`: the kernel uses this message's `messageId` as the thread key, and replies are delivered into the thread rooted at it, so later replies land in the same conversation. Direct messages carry none.
- **`sender.tenantId`** is the enterprise the speaker belongs to (same definition as above). For people whose tenant differs from the connection's (external contacts, other companies in a shared channel, other Slack Grid workspaces) the kernel **allows binding only**, and does not treat them as anonymous even if the connection has anonymous guests enabled.
- **`sender.displayName` / `avatarUrl`**: include them if you can get them (Slack takes the event's own `user_profile`, otherwise `users.info`; Lark uses the user info API). The lookup needs a short timeout, and if it can't be found leave it out; it must not drag past the platform's acknowledgement deadline. The kernel shows the display name on the binding confirmation page (anti-phishing), and falls back to `externalId` when absent.
- **`sender.timeZone` / `sender.locale`** (optional, run context spec §3.4, maintainer decision 2026-11-08): the sender's IANA time zone and language tag on the platform (Slack `users.info` with `include_locale=true`: `user.tz`, `user.locale`), on `message` events, cached per user, under the same short timeout. The kernel drops an unknown zone and normalizes the language (`zh` / `zh-*` Chinese, any other tag English), then records on the `user_message` what it used: time zone = the platform's, else the account setting, else the org default; language = the platform's, else the UI language of the person's most recent web message in the org (`latestWebLocale`: their 20 latest non-IM chat conversations), else the org's `locale` (`conversations/message-context.ts`). The next run's `run_context` takes them from the log; a message from an older log without them falls back the same way at run start (`RunContextService`). Tests: `inbound.test.ts` "IM sender time zone and language", `run-context.http.test.ts`.
- **`text` has the bot @ stripped**, and `mentionsBot` separately says whether the bot was @-mentioned; only tidy the spaces on both sides of the @, and keep newlines and indentation (code blocks must not be crushed). @-mentions of other people are replaced with a readable `@name`.
- **Commands in the text are the kernel's** (do not parse them in the extension): a direct message `/new` starts a new conversation and `/device [name]` lists or sets the person's IM default device (the next new conversation is bound to it; in a group `/device` is plain text); otherwise a text that, with the bot @ stripped, starts with `/name args` (`/<plugin>:<name>` too; lowercase name, then a space or the end) and names a skill the bound person may invoke on the connection's agent is posted as a skill invocation (phase D, `channels/inbound.ts`, the same `postUserMessage` path as the web: `skill.not_invocable` or `validation_failed` posts the text as typed, so a message is never lost; a `/project:<name>` skill the conversation's project cannot serve now, `skill.project_unavailable`, is the one refusal that posts nothing: the kernel answers with the reason's phrase (`projectSkillGone` / `OutsideMode` / `Unreadable` / `Unparsable` / `Unsupported` in `channels/phrases.ts`, project root spec §4.6); `/new` and `/device` are reserved in direct messages; `/etc/hosts` is plain text). So keep the leading `/` exactly where the person typed it when stripping the @. A forked skill's sub-agent approvals use phase C's cards; the parent's answer is posted to the thread as usual. No menu or autocomplete in IM. **Slack**: the client treats a message starting with `/` as a Slack slash command, so invocation works after a mention (`@bot /fix-issue 12`); whether a direct message `/fix-issue 12` reaches the bot is on the live checklist (registering app slash commands is a later option). Lark passes the text through. Tests: `packages/kernel/test/channels/inbound-skills.test.ts`.
- **M4 handles text only**: attachments such as images and files are ignored, and no event is sent when a message has only attachments (for a file share with a caption, only the caption is taken).
- **Edits and recalls / deletions send no event**; messages from the bot itself and other bots are ignored.
- In group chats the extension forwards thread replies faithfully (including `mentionsBot: false`), **and the kernel currently handles only group messages that @-mention the bot** (D4), so thread follow-ups need another @.
- **`card_action`**: `messageId` = the id of the message the card is in (the same for multiple clicks on the same card); `eventId` = the platform's unique id for this click, included if you can get it (Slack `<channel>:<card ts>:<clicker>:<action_ts>`, Lark callback `header.event_id`), and the kernel dedups platform redeliveries by it; in group chats include `target.threadId` if you can get it, and when you can't, the kernel uses the thread recorded when the card was sent.
- **`target.chatType` in a card click is only a reference value**: the kernel first checks that the chat of the click matches the target recorded when the card was sent (`channel_card_messages`), then resolves the clicker and the reply using the **recorded** conversation type, chat and thread. On a mismatch it only replies "cannot handle", and neither resolves the speaker nor sends a binding link. So tampering with the conversation type in a button callback value, or forwarding the card, has no effect.
- `directory_changed`: when the platform pushes personnel changes (Slack `team_join` / `user_change`, Lark `contact.user.*_v3`), send `{ type: "directory_changed", tenantId }`, and the kernel merges them by the minute and triggers one directory sync.

### `connect` and acknowledgement (ack)

- `onEvent` is implemented by the kernel: it only dedups (`message` by `messageId`, `card_action` with an `eventId` by `eventId`, 24 hours each) and durably enqueues the event on the queue `cap-kernel-channels`, returning quickly. **Resolving means the kernel has reliably received it.**
- The extension **acknowledges to the platform only after `onEvent` resolves**; on reject **don't acknowledge** (e.g. the handler rethrows so the platform SDK replies 500), so the platform redelivers. The extension doesn't retry `onEvent` itself, and doesn't do slow work before `onEvent` (profile lookups need a short timeout; the platform acknowledgement deadline is only a few seconds for both Slack and Lark).
- Ignored events are acknowledged directly.
- `connect` returns only when `signal` aborts. If it throws or returns early, the kernel records the connection's `last_error`, backs off exponentially (doubling from `channels.retryBaseMs`, capped at 5 minutes), and any replica retries.

For Slack Socket Mode, read envelopes through the socket's async iterator. The broker records a
slash command only when the iterator yields its frame. Reading messages with `addEventListener`
alone grants no command action. The plugin submits only `{ trigger_id }` to verify the sender's
DM or echo a command. Outside a DM, the echo posts the command arguments publicly in the
conversation. Never put secrets in a command.

### Webhook inbound (optional, `Channel.webhook`)

**Fields per inbound mode** (spec `2026-11-09-channel-inbound-mode-fields-design.md`): a top-level
connection field with the hint `ui(…, { inboundModes: ["webhook"] })` belongs to those modes. Forms
draw it only there and require it there; `ChannelConnections` refuses a create, a config change or a
mode switch that leaves a field of the effective mode empty (400 `extension.config_invalid`, one
issue per field, stored secrets count), on top of the zod parse (`assertModeFields`, using the SDK's
`missingInboundModeFields` on the form JSON Schema). A rename or status change does not re-check.
`POST /channels` takes `inboundMode` (webhook: 409 `channel.webhook_unavailable` as a switch), and
`GET channels/schema/:plugin` answers `inbound: { webhookSupported, webhookAvailable, webhookPublic }`
(`isPublicHttpsUrl` on `channels.webhookBaseUrl`; 新建渠道 defaults to long connection when it is
not public). `fake-im`'s `webhookToken` carries the hint. Tests: `webhook.test.ts`.

Inbound is a **long connection by default** (M4 shipped long connection only; since M7 a channel extension may also implement `webhook`). A connection is switched to webhook mode by an org admin (`PATCH /api/v1/orgs/:orgId/channels/:connectionId` with `{"inboundMode": "webhook"}`); this works only when the extension implements `Channel.webhook` and `channels.webhookBaseUrl` is set. The platform then calls `POST <channels.webhookBaseUrl>/channels/webhook/<connectionId>` on a **gateway** replica, and the connection gets no `connect` call.

- **`handle({ connectionId, config, request, signal })`** returns one of three results (`ChannelWebhookResult`): `respond` (answer directly, no events: the URL-verification challenge), `events` (hand `InboundEvent`s to the kernel plus the `ack` response), or `reject` with 400 / 401 / 403 (not genuine; nothing is enqueued).
- **Signature verification, decryption, the challenge handshake and timestamp replay checks are the extension's job.** The kernel knows no platform formats and puts no authentication on the route. `request.body` is the raw bytes (verify over them), `headers` are lower-cased, and `receivedAt` is the kernel's receive time for replay checks. Fail closed: anything not provably genuine is `reject`.
- **Ack only after every `onEvent` resolved.** The kernel enqueues each event like a long connection's `onEvent` and writes your `ack` only when all resolved; if any rejects (or the 10 s deadline passes) it answers 503 `channel.webhook_retry` and the platform redelivers. An empty `events` list just acks (ignored events are still acknowledged).
- **Dedupe reuses the long connection's keys**: `messageId` for messages, `eventId` for card clicks. Keep them identical in both modes, so a redelivery or a switch of mode cannot process a message twice.
- **Keep it quick**: the platform's ack deadline is a few seconds. Parse, verify and return; no slow lookups.
- **What the kernel answers itself**: 404 `channel.webhook_not_found` (unknown, disabled, not in webhook mode, extension off for the org, or provider paused by the platform; the same body for all), 503 `extension.unavailable` (extension not loaded on this replica), 413 above `channels.webhookMaxBodyBytes` (1 MiB), 415 for a malformed `Content-Type`, and 500 when `handle` throws. Every response carries `x-content-type-options: nosniff` and `content-security-policy: default-src 'none'`; plugin-set `set-cookie` and framing headers are dropped.
- **Pausing a webhook provider**: IM platforms may retry requests and then drop events when their retry window expires. After a long pause, check the external platform before assuming events will flow again. Slack may require re-enabling event subscriptions.
- **The seen marker**: an accepted `events` result sets the Redis key `capk:channel-webhook-seen:<connectionId>` (ISO time, TTL 7 days) at most once a minute per connection (`SET … NX EX 60` on a minute key), never a PG write and never inside a transaction; a Redis error is logged and never fails the request. The setup check `capybara:webhook-received` reads it (`packages/kernel/src/setup/kernel-checks.ts`).
- **Deployment**: the route is served only by the `gateway` role, on the kernel HTTP port and outside `/api`; `channels.webhookBaseUrl` (public https origin) is set on `api`, which shows each connection's callback URL. See `docs/deploy/README.md`, "IM channels: inbound modes".
- **Tests**: `@capybara-hq/testing` signs requests like the platform does: `signFakeWebhook(body, secret)` (the `fake-im` extension's HMAC header `x-fake-signature`, with `fakeWebhookEvents` / `fakeWebhookChallenge` bodies), `signSlackWebhook(body, signingSecret, ts)` (`x-slack-request-timestamp` + `x-slack-signature`) and `encryptLarkWebhook(payload, encryptKey)` (AES-256-CBC body `{"encrypt": ...}`). Cover: a bad signature and a stale timestamp are rejected, the challenge is answered, no ack when `onEvent` rejects, and a redelivered event is processed once. Kernel side: `packages/kernel/test/channels/webhook.test.ts` and `webhook.dual.test.ts` (on `fake-im`).

### Reconnection

The extension owns its reconnection loop inside `connect` (turning off SDK reconnection that swallows errors, backoff with jitter, abortable waits; see the plugins repository's skill). What the kernel needs: `connect` throws after repeated failures or an explicit refusal (so the kernel records `last_error` and takes over backoff), never uses `setTimeout` (`plugin-timer` of `check:extension-state`), and closes its socket and returns promptly when `signal` aborts.

### `send` / `update`

- `message.text` is Markdown, to be converted to the platform's native rich text, **not translated**. When it exceeds the platform's per-message limit, the extension splits it into several messages itself and sends them in order, **returning the id of the last one** (the kernel edits that one afterwards).
- When the new text of `update` exceeds the per-message limit and can't be made into one message -> throw a non-retryable `ChannelSendError` with `reason: "too_large"`: the kernel then `send`s the full text as a new message (split by the extension). `update` is never called on a channel with `features.edit` false; when a card's state changes the kernel sends a new card instead, the old card's buttons are still clickable, and the kernel replies "already handled".
- `features.minEditIntervalMs`: the minimum interval the platform allows between two edits of the same message; the kernel's streaming draft update interval is `max(1000, minEditIntervalMs)` (Slack 2500, Lark 1500). Higher concurrency is covered by rate-limit errors + backoff.
- `locale` (`"zh" | "en"`): the recipient's language (run context spec §3.4, maintainer decision 2026-11-08), not just the org's: fixed wording the extension renders itself (buttons, fallback text) is chosen by it. **Kernel IM text speaks the person's language**: inbound replies (`/new`, `/device`, bind prompts, notices) use the sender's platform `locale`, else the bound person's latest web message language (`latestWebLocale`), else the org's (`recipientLocale` in `conversations/message-context.ts`); card-click replies the same for the clicker; delivered cards and notices use the `locale` recorded on the conversation's latest `user_message` (`conversationLocale` in `channels/outbound.ts`), so in a group thread a card speaks the language of the person who triggered the run (the requester). Every value is read from PG when needed, never cached in process. Tests: `inbound.test.ts` "kernel IM text in the person's language", `outbound.test.ts` "cards speak the requester's language".
- `idempotencyKey` (optional): at most 40 `[A-Za-z0-9_-]` characters (the kernel actually gives 32), identical on every retry of the same logical message. Pass it through when the platform supports idempotent sending (e.g. Lark `uuid`; when split into several messages the i-th uses `<key>-<i>`), and ignore it when unsupported (Slack).
- For a channel with `features.cards` false, the kernel first falls each card back to text via `renderCardAsText(card, locale)`, joins them after the body separated by blank lines, and the message handed to the extension has no `cards` (Ruling A33, `packages/kernel/src/channels/features.ts`). The fallback text is **Markdown** (converted by the extension to native rich text, like `message.text`); model-controllable fields (approval title, call summary, question title, answer summary) are placed in inline code / fenced code blocks and won't turn into links; the extension's converter must display code content as is. An extension that declares `cards: true` receives `message.cards` and renders native cards itself; when a card can't be rendered (for example a button callback value over the limit) the extension falls back to a link or text itself.
- For a channel with `features.threads` false (the platform has no threads), the target the kernel hands the extension has no `threadId`, and replies are sent straight into the chat. Inbound events generally carry no `threadId` either (the platform has no thread to fill in); without it, each @ message in a group opens its own conversation.
- When `features.edit` is false no streaming draft is sent, only one message at finalization (see above).
- **Progress card** (process blocks spec §6): on a channel with `features.edit` the kernel sends one `progress` card per run and edits it in place (`packages/kernel/src/channels/progress.ts`: a pure fold of the run's events, kept serializable between jobs; the message id lives in PG); only a channel declaring `features.progress` gets the native card, any other gets its `renderCardAsText` text, sent once and edited in place the same way. A new run first lands the previous run's pending final edit. A run that finishes with no answer after its last narration sends that narration as its answer (`promotedAnswer`). Its elapsed time refreshes only when its content changes, and the finished meta has no todo count (the kernel cannot read a pinned card's counts). Narration (the text of a step that also has a tool call) is never sent as its own message when a progress card is used: it is the card's status line. With the card the streaming draft is not used; the answer is one new message (edits do not notify). Without `features.edit` there is no card: in `detailed`, one "working" message, then a milestone message when the pinned card's `text` changes, at most one a minute, and a trailing milestone at run end when the pinned text moved on since the last one sent; in `brief`, neither (only the answer, blocking cards and the merged handoffs).

### `sendFile` (spec `2026-11-18-channel-file-delivery-design.md`)

Optional and additive (still `channel@1`). `sendFile({ config, target, file, signal, locale, idempotencyKey })`
sends one file as one message and returns `{ messageId? }` (the id only binds a scheduled run's thread; return
it when the platform gives it). `file` is `{ name, contentType, kind: "image" | "file", data: Uint8Array }`: the
whole file in memory, never above `features.files.maxBytes`. `target` has no `threadId` on a channel without
threads. `name` is model-controlled: show it, never interpret it. Never put an upload URL in an error.

- **How the kernel decides** (`packages/kernel/src/channels/file-delivery.ts`, called by the outbound `Delivery`
  for each `artifact_created` event, in log order, one message per artifact): native when the session has
  `features.files` and `sendFile` and `size <= min(features.files.maxBytes, channels.fileMaxBytes)`; otherwise a
  **link line**. The key must start with `artifacts/<conversation id>/` (a foreign key goes to the link line
  without reading the object) and size 0 goes to the link line. `kind` is `image` when the type (no parameters,
  lower case) is in `IMAGE_MEDIA_TYPES` and `size <= imageMaxBytes ?? maxBytes`, else `file` (SVG is a file). A
  plugin may send an `image` as a file when the platform refuses it as a photo, never the reverse. The object is
  read from `storage.kernel(orgId)` into one buffer, stopping at the cap.
- **Config** (deployment level, not hot, not org-overridable): `channels.fileMaxBytes` (default 20 MiB; `0` =
  never native, every artifact becomes a link line) and `channels.fileConcurrency` (default 4: reads and uploads at
  once per process, a process-local semaphore guarding memory, no shared state). Memory bound per worker replica:
  `fileConcurrency x fileMaxBytes`.
- **Keys** (all `[A-Za-z0-9_-]`, derived from `key(seq)`): the file itself `key(seq)`, the link line
  `key(seq, "-link")`, a scheduled-run root `key(seq, "-root")`. A crash between send and `advance` resends with
  the same keys (Lark deduplicates by `uuid`; Slack and Telegram may show the file twice, the accepted cost).
- **Link line**: one text message through `send`: `phrase("fileOnWeb")` with `http.publicUrl` set, else
  `phrase("fileOnWebNoLink")`; the name in inline code.
- **Failures:**

| Situation | Outcome |
|---|---|
| no `sendFile` / `features.files`, `fileMaxBytes` 0, over a cap, size 0, foreign key | link line, advance |
| object missing or storage unavailable | link line, advance (`warn`) |
| non-retryable `too_large` | link line, advance (`info`) |
| non-retryable `rejected`, or non-retryable with no reason (the SDK counts that as `rejected`) | link line, advance; the redacted message goes to the connection's `last_error`. Map a missing upload permission or scope to `rejected`, not `auth`, so text keeps flowing |
| non-retryable `auth` / `target_gone` | as for text: stop the round, `last_error` for `auth`, automation paused |
| retryable or any other error | rethrown: BullMQ backoff with `retryAfterMs`; after the last attempt the next event resumes from `last_seq` |
| the link line itself fails non-retryably | the event's poison counting (3 failures, then skipped) |

  `too_large` and `rejected` do not count towards the poison limit.
- **Scheduled group run whose first post is a file**: the kernel first sends a one-line text root
  (`phrase("fileRoot")`: "File `x`:" / "文件 `x`：", key `-root`) through `send`, which binds the thread, then the file into the thread.
- **Tests**: `file-delivery.test.ts` (decisions), `outbound-files.test.ts`, `outbound-files.dual.test.ts`
  (replicas, resume with the same keys), on `fake-im` and the fakes' upload endpoints (`sendFile` on `fake-im`,
  fake Slack / Lark / Telegram upload endpoints).

### Failure classification (`ChannelSendError`)

| Situation | Throw | What the kernel does |
|---|---|---|
| rate limit, platform 5xx, network, timeout | `retryable: true`, with the platform's `retryAfterMs` | retry after backoff (with an attempt cap) |
| credentials invalid, permission revoked, app disabled | `retryable: false, reason: "auth"` | record the connection's `last_error`, stop delivery for this conversation this round |
| bot removed from the group, group dissolved, user unreachable | `reason: "target_gone"` | stop delivery for this conversation this round, not counted as a poison event |
| content rejected by the platform | `reason: "rejected"` (treated as this when no reason is given) | skip the same event after it fails 3 times, and make a best effort to reply with "please handle this on the web" |
| still over the limit after splitting / edit too long | `reason: "too_large"` | same as above; on `update`, send a new message instead |

The kernel treats other exceptions as retryable (a limited number of times). Use `isChannelSendError` to check (duck typing, not `instanceof`). The error message carries only the step and the platform error code, **not tokens, request headers or response bodies** (`cause` may attach the original error, but the original error itself must not contain credentials either).

### Automations in a chat (spec `2026-11-11-scheduled-tasks-design.md` §8, the feature's original design)

A `chat` automation posts into an IM chat as its creator. **A DM** reuses the creator's live DM thread
(`channel_threads`, key `dm:<externalId>`) or, after `/new` or with no live thread, creates a
conversation and binds it there (`findOrBindThread`), then queues the prompt in it. **A group**
needs a channel with `features.threads` (else the run is skipped, `unsupported_target`) and a
thread row of the creator in that group: each run gets a new conversation whose
`channel_deliveries` row has no thread yet and `pending_thread_account_id` = the creator. Outbound's
first successful post is the thread's root: `ChannelOutbound.bindThreadIn` (conditional on the
binding still pending, so idempotent) sets `target.threadId` = that message's id, clears
`pending_thread_account_id` and inserts the thread row (key = the root's id, account = the
creator), so a reply in that thread continues the run's conversation, for the creator only (thread
rows are per account). The bind is written before the lease check, so a retry never posts a second
root. **A delivery that fails for good** with `ChannelSendError` `target_gone` or `auth`, for a run
serving an automation (`runs.automation_run_id`), pauses it with `target_gone`
(`pauseFor` in `outbound.ts`); there is no automatic resume after credentials are rotated: the
creator resumes it. Nothing changes for channel extensions: these are ordinary `send` calls whose
target gains a `threadId` after the first. Tests: `packages/kernel/test/automations/channel-delivery.test.ts`.

### Sub-agents' approvals and questions in a channel thread (phase C)

A sub-agent runs in a child conversation that has no channel binding. When it waits for a person, the
kernel appends `subagent_waiting` to the **root** conversation of its tree, at any depth (agent map
spec §7). The kernel posts ordinary questions inline and sends approval review links in the root thread.
The approval link opens the parent with the relevant child selected for review in a web session.
The kernel refreshes the card when the root receives `subagent_finished` or at the next wait for a
deeper sub-agent. A `connect` wait is reported through the child's result.

## Card spec (`cards.ts`)

`ChannelCard` is produced by the kernel, and the extension renders it in each IM's native format:

| `kind` | Content | Interaction |
|---|---|---|
| `approval` | title, `toolName` (carries `<display name> [<tool>]`, just the name for a builtin; the kernel no longer sets `appName` on approval cards, connect cards still carry it), agent, `inputPreview` = the **call summary**, never the raw input (maintainer decision 2026-11-08: the input may hold a whole prompt and a group sees the card): the tool's confirmation summary in the card language (Platform operations, per-call policies), else `<title>: <key argument>` as the web's tool row picks them (either alone, may be empty), redacted by connection secrets and credential-like keys, ≤300 characters (`callSummary` in `channels/cards.ts`); `renderCardAsText` labels it Summary / 摘要 and leaves the line out when empty; the full input is behind `webUrl`, optional scopes `scopes`, `expiresAt`, `state`, `decidedBy`, `webUrl` | Show the outcome and details link. Pending approvals use a review link. |
| `question` | `form` (`InputForm`), `state` (`pending` / `answered` / `skipped` / `expired` / `cancelled` / `woken`), `answerSummary`, `webUrl`, `textReply?` (`plain` in a DM, `mention` in a group thread; set on a pending card of the conversation's own run, never a sub-agent's) | when `questionRenderableInline(form, { textReply: card.textReply !== undefined })` is true (exactly one enum field, single-select ≤5 / multi-select ≤10; "other" only with `textReply`, and then no Other button: Other is a plain reply) it is answered inside the IM, otherwise only the web link is given; a form with `choices` (core#867: a boolean or single enum answered by 1 to 3 buttons, first primary) is always inline: draw `questionChoiceButtons(form, locale)` as buttons whose click answers the field with the button's `value` (a boolean stays a boolean), and show `questionBody(form, locale)` under the title; a pending card with `textReply` shows `questionTextReplyHint`; `skipped` = the person replied with a message instead (the kernel replaces the card); `woken` = a watched wait its watcher ended (label 等待已结束 / Wait ended); label states with `questionStateLabel` |
| `connect` | `appName` (connect cards still carry it), `url` | link button |
| `bind` | `text`, `url` | Link to web review in a DM or group thread. Identity binding links are DM-only. |
| `progress` | `state` (`running` / `waiting` / `finished` / `stopped` / `failed`), `title`, `meta?`, `status?` (the latest narration), `pinned?` (Markdown), `steps` (at most 3, plain text, model-written arguments: code spans in the text fallback), `pending` (handoff links), `url` / `urlText` (the run on the web) | none; edited in place by the kernel, never sent on a channel without `features.edit`; sent natively only with `features.progress` (else as its text fallback) |

- Validate the structure with `validateChannelCard(card)` (returns a list of problems); URL fields must be absolute http(s) addresses of at most 2000 characters.
- For fallback text always use `renderCardAsText(card, locale)` (Markdown, including links; model-controllable fields in code), and don't write your own; when `cards: false` is declared the kernel has already done it for you.
- Only ordinary questions accept inline answers. Approval callbacks from older messages never decide. Keep the inbound event contract and deduplication for both kinds.

## Process display (`process_display`)

A per-connection setting, `processDisplayOf` in `features.ts`: `detailed` | `brief` | `off`; stored NULL means the default by chat type (direct chats `detailed`, group chats `brief`; the web's Default option saves NULL). `brief` sends only the finished summary line, pending actions and the answer; `off` sends no progress card and keeps the pre-progress delivery exactly (streaming draft and narration messages), as the escape hatch.

## Security rules every channel extension follows

The kernel hands model-controllable text to extensions and relies on them for these (the platform-specific escaping is in the plugins repository's skill):

- **Model text must not @ everyone or anyone**: the extension escapes the platform's control sequences (`<!channel>`, `<at id=all>` and the like) in the body and in every card field.
- **Link allowlist**: only `http(s)://` (and, where the platform has it, `mailto:`) become links; a card's link buttons use only http(s) addresses.
- **Credentials stay out of logs and errors** (`last_error` included). The kernel registers deployment-level `secret()` fields and a channel connection's secret fields for redaction, but redaction is only a backstop.
- All credentials are passed in by the kernel from config, so a channel extension **doesn't need `permissions.secrets`**.

## Who manages connections (`channels.manage` / `channels.connect`)

Org admins (`channels.manage`) manage every connection of the org. Members (`channels.connect`,
workspace nav spec §4.1) list every connection, but one they did not make comes back projected by
`viewsFor` / `memberView` (no `config`, `secrets`, `webhookUrl`, `botUserId`, `tenantId`,
`guideAck`, guide state or `lastError` text, only `hasError`; `agentId` null unless they see the
agent under `visibleTo`). They connect only an agent they own (`agents.owner_account_id`), and act
only on connections whose `created_by` is theirs (`channel.not_owner`): removing one or only
disabling it (`{ status: "disabled" }`) always works; any other edit and guide-ack also need the
connection's current agent to be theirs (`channel.not_owner`) and the org switch on. They never set
`unboundPolicy`, turn webhook inbound on or leave it (`channel.admin_only_field`). The org switch
`channelsMemberConnect` (absent = on; an API token or the Platform tool may only turn it off)
refuses new member connections and those edits (`channel.member_connect_off`); existing member
connections keep running until an admin or their maker disables or removes them. The controller checks first; every
transactional write re-checks the role and the rules under the org lock (`assertCanCreate`,
`assertCanChange`), and the Platform operations call the same checks. Tests:
`packages/kernel/test/channels/member-connections.http.test.ts` (also the switch and the
members' plugin reads).

## What the kernel owns (extensions must not do these)

- **Long connection and leader election**: runs only on the gateway role (outbound delivery and inbound jobs stay on the worker role). Each channel connection in long-connection mode is held by only one replica at any moment (Redis lease `capk:channel-lease:<id>`, TTL `channels.leaseTtlMs` default 30s, a `LockService` lease renewed every TTL/3 and once per heartbeat round; heartbeats and scans every `channels.scanIntervalMs` default 10s; a renewal that keeps failing until the key would expire counts as lost and drops the connection); if the holder dies, another replica takes over after the lease expires; when a connection is disabled, deleted or has its credentials rotated, the holder disconnects and reconnects with the new config. **Fair sharing**: gateway replicas heartbeat into `capk:gateway-replicas:<plugin>` (per extension, so a gateway that cannot load the extension does not count). Each scan, a replica claims connections only up to its target, `floor(runnable / live)` (the remainder goes to the lowest replica ids) plus `channels.shareSlack` (default 1); above the target it hands back one connection per scan round (the most recently connected) with a short handoff marker so it does not re-claim it. The lease alone still guarantees one holder; sharing only decides who claims, so adding gateways spreads connections but adds no throughput (work happens on the worker role). The extension's `connect` handles just one connection and doesn't decide "whether I should connect". **When an extension is disabled, uninstalled or upgraded to a new instance while running (C17)**, the kernel's `ChannelSupervisor.pluginChanged` hands back all of that extension's long connections held on this replica: it aborts the `signal` of the old instance's `connect`, waits for it to return, then releases the lease; if the extension is still there (a new instance), the next scan has any replica run leader election again for the new instance, and revoked ones no longer connect. So `connect` must respond to `signal` promptly and return, and must not swallow the abort and keep reconnecting.
- **Isolated gateway terms and grant fences** (`isolated/revision.ts`, `point.connect`): an isolated `connect` runs as terms under one supervisor lease. A term whose grant is fenced without a revocation (`IsolatedGrantUncertain`: a failed recheck query, a recheck still pending at the settle deadline, an expired epoch, or an unconfirmed epoch at admission) stops at once; the loop reopens it after 0.5 s doubling to 8 s (jittered), and the new term's admission checks PostgreSQL before it serves. A real revocation or denial (a plain `refused`) ends `connect` for good; after `MAX_GATEWAY_GRANT_REOPENS` (5) consecutive inconclusive fences without a served event, `connect` rejects and the supervisor's backoff takes over. Fences of in-flight calls are logged (`isolated extension grant fenced without a revocation`) and counted in `capybara.isolation.rejections` (`grant_recheck_failed`, `grant_recheck_deadline`, `grant_epoch_expired`, `grant_epoch_unconfirmed`; a give-up `grant_gateway_closed`; alert `IsolationGrantFences`). A fence that lands before dispatch or races the term's own renewal is still taken from the grant's authority signal (`gatewayFence` in `send`). Test with a real child lane: `test/extensions/isolated-gateway-reopen.test.ts` (#2195).
- **Durable inbound and outbound**: inbound is processed in a queue (retry with backoff on failure, 5 times in total), outbound resumes delivery by conversation event sequence number (`channel_deliveries.last_seq`), after a crash another replica continues delivering without duplicates; streaming drafts, finalization and card state updates are all orchestrated by the kernel. The delivery is owed (transactional outbox spec §8.1): every event append of a conversation with a channel target (`channel_deliveries`, read in the append's row-lock statement) adds its `deliver` job (`deliver-<conversation>-<seq>`) to the outbox in the append's transaction, so replies, approval decisions, question answers and wait stops all owe it; `ChannelJobs.bind` records the target and owes the first one together. `ChannelJobs.enqueue` is left for hints (`run.started`, so drafts stream at once) and catch-ups (a finished job's re-check, a card click's thread, a connection that can deliver again). The deliver and catch-up payloads carry only the conversation or connection id. The worker looks up the stored connection and enters its org before delivery or catch-up. Tests: `packages/kernel/test/channels/outbox-delivery.test.ts`, `lifecycle.test.ts`.
- **Dedup**: inbound by `messageId` / `eventId`, outbound by `idempotencyKey` and the delivered sequence number.
- **Card callbacks** must match the recorded connection and chat. Resolve the sender as for other inbound events. Refuse approval callbacks. For ordinary questions, enforce the guest thread restriction and let the question service authorize the answer. Local-agent permission requests use a separate external request contract.
- **Identity resolution, binding, anonymous guests, fixed wording** (i18n, by the org's `locale`).

So an extension **must not keep shared state across calls** (module-level Maps, in-process events and timers are all out, and `check:extension-state` blocks them). The only in-process caches allowed are read-only lookup caches that are "correct even if lost", created in the factory function with a size cap and expiry (for example a display name cache of 10 minutes / 1000 people, a tenant token cache until 3 minutes before expiry).

## `identity-source@1`

```ts
interface IdentitySource {
  label: { zh: string; en: string };
  tenant?: IdentitySourceTenant; // { label, help?, pattern?, placeholder?, neverTrusted? }
  authorizeUrl(args: { config; redirectUri; state; nonce; codeChallenge?; codeChallengeMethod? }): string;
  callback(args: { config; redirectUri; query; nonce; signal; codeVerifier? }): Promise<ExternalIdentity>;
}
```

- Deployment-level: `config` is `config.deployment`, and the login page shows the source only after a super admin turns it on: the kernel-owned `deployment_settings` row `loginSources` (`LoginSourcesService`, read from PG per use; `enabled`, `signUp: link | create`, `trustedTenants`, array order = login page order), edited in the 登录 section of the extension's admin page or through the `login-sources.*` Platform operations. There is no startup config for it. A source whose deployment config is incomplete is not offered and cannot be enabled (`login_sources.needs_config`). The callback address is `<http.publicUrl>/api/v1/auth/sso/<plugin name>/callback`.
- The state, nonce and PKCE verifier are all generated by the kernel and stored in Redis (state is single-use and bound to the browser that started the login).
- **`source` must be `` `${extension name}:${tenantId}` ``**: the kernel checks it after the callback and rejects a mismatch as an identity source error (Ruling A19).
- **`externalId` must be the same kind of id as the `sender.externalId` in that platform's channel inbound** (the same app, the same definition), otherwise login and the bot can't match people.
- **`emailVerified` is true only when the platform docs explicitly say the email is verified** (Slack OIDC's `email_verified`); report false when the docs don't say. It decides whether an existing account can be merged by email.
- **An isolated source narrows `emailVerified` in its reviewed policy**: `identityPolicy.mapping.emailVerifiedRequireAny` lists conditions (`{ claimPresent: CLAIM }`, a non-empty string claim; `{ emailDomain: [DOMAIN, …] }`, an exact lower-cased domain match), and the kernel reports a verified email only when the `emailVerified` claim is `true` and one condition holds (Google: `hd` present or `gmail.com`). It can never raise an unverified email, and it is part of the reviewed exchange key.
- **Use PKCE if the platform supports it**: put `codeChallenge` / `codeChallengeMethod` in the authorization address and pass `codeVerifier` when exchanging the token (Lark). If it isn't supported, ignore it and write the reason in the README (Slack OIDC doesn't declare PKCE).
- **Validate the ID token if there is one**: JWKS signature, `iss`, `aud = clientId`, not expired, `nonce` equal to the one at initiation; the userinfo's user / tenant must match the ID token. Where there is no ID token (Lark), check that the user's tenant equals the login app's tenant, and that `redirect_uri` matches strictly.
- **Refusing an account on purpose: throw `IdentitySourceRefused`** (SDK) from `callback` when the verified response names an account the configuration does not allow (a hosted domain or tenant outside the allowlist, a consumer account where only organization accounts are allowed). The kernel matches it with `isIdentitySourceRefused` (duck-typed on `name`, so another SDK copy still matches) and sends the person to `/login?error=sso.account_not_allowed`; the message is logged at warn, never put in the URL or shown, and no identity, account or session is created. Throw it only after the response itself was verified (ID token, nonce, PKCE, tenant match): a failed check, a network error or an upstream error stays a plain error (`sso.provider_error`). State and the browser binding are checked before the plugin runs, so a refusal never skips them.
- Request only the scopes login really needs: requesting a scope the app hasn't been granted makes login fail for everyone (Lark 20027), so Lark login carries no scope (Ruling A31).
- **Declare `tenant`** so the console can label and check trusted tenants (`validateTenantId`: pattern, `neverTrusted`); trust is checked against the current declaration at use, so tightening it in an upgrade takes effect at once.
- Merging by verified email takes effect only for a source key `<plugin name>:<tenant>` whose tenant is in that source's `trustedTenants` (and the source is loaded).
- The callback decides by spec §4 of `docs/superpowers/specs/2026-11-26-login-extensions-design.md` (`decideSsoCallback`): an unlinked identity on sign-in goes to the **link page** (`signUp: link`, the default; a Redis ticket `cap_link_…`, 10 min, bound to the `cap_sso` cookie, single use, burned after 5 wrong passwords) or creates an org-less account (`signUp: create`); a `bind` row never signs in (link page). A **link intent** (the linked accounts page) starts only from the CSRF-protected `POST /api/v1/auth/sso/:plugin/start`, needs the same session at the callback (`sso.session_mismatch`), and never creates an account or switches the session.

## `directory@1`

```ts
interface Directory {
  configured?(config: unknown): boolean;
  listMembers(args: { config; orgId?; cursor?; signal }): Promise<{ members: DirectoryMember[]; next?: string }>;
}
```

- **`config` and `orgId`**: `config` is the extension's effective config for the org (its copy of the overridable fields, or the platform's); `orgId` is the org the call is made for, always set by the kernel (optional in the type, as on `web-search@1` / `web-fetch@1`). A URL that may come from the org's copy is fetched through `configUrlFetch(ctx.net, { url, platform, orgId })` (`plugin-org-url-net`), so it goes out under that org's network allowances; without `orgId`, `ctx.net` reaches public addresses only.
- **Manual sync errors** (`POST /api/v1/orgs/:orgId/extensions/:extension/directory/sync`, 202 with a job id): no directory 404 `extension.not_found`, not enabled 409 `extension.not_enabled`, effective config invalid 409 `extension.needs_config`, `configured()` false 409 `directory.not_configured`, and 503 `directory.unavailable` when the kernel cannot read whether the extension is enabled or its effective config (a transient failure, e.g. the database; scheduled syncs skip with reason `state_unreadable` and log it).
- **Pagination**: each call returns one page and the next-page cursor `next`, and the last page has no `next`. The kernel gives each page a 60-second limit and a round at most 10000 pages. Put everything needed to continue in the cursor (the extension is stateless).
- **`configured(config)`** (Ruling A28): implement it when the same extension also provides channel and other extension points and the directory fields are optional in the effective config. When it returns false, the kernel silently skips the hourly scan, `directory_changed` and the pre-removal re-check, and a manual sync returns 409 `directory.not_configured`. It must be a pure function (no requests, no throwing).
- **Throw when not configured or the credentials are wrong, and never return an empty list**: an empty list equals "everyone has left".
- **If the listing is incomplete it must fail**: any page that can't be fetched in full (insufficient permission, rate-limit waiting over budget, the department structure changing mid-sync, the tenant changing within a round, a status field unavailable for lack of permission) throws. The kernel removes people only when the whole round completes successfully; on a mid-round failure it only adds and doesn't remove. Don't "return whatever you could get on a best-effort basis".
- **Rate limiting**: within the page, retry for the wait time the platform gives, with a budget on cumulative waiting (the official extensions use 30 seconds per page and at most 3 per request); beyond it throw "rate limited", and this round is treated as incomplete.
- **`active: false`** reports someone as left (Slack `deleted`, Lark `is_resigned` / `is_frozen` / `is_exited`); people who aren't formal members are not reported (Slack guests `is_restricted` / `is_ultra_restricted` aren't synced, Ruling A29; Lark inactive and not-joined people aren't reported; bots and Slackbot aren't reported). It doesn't matter if the same person appears several times; the kernel dedups by identity.
- Protections on the kernel side (the extension needn't implement them, but should know):
  - Only memberships with `memberships.source = "directory:<plugin>"` are revoked; people added manually / by invitation are never removed by sync, and the account itself is not deactivated.
  - **Mass-removal guard** (Ruling A17): in a round not triggered manually, if the planned removals exceed `max(5, 20% × the current number of directory members)`, or the list has no active members while directory members already exist, it is treated as incomplete and nothing is removed, with the audit event `org.directory.removal_blocked`; a manual sync is not subject to this limit.
  - **Changes during sync** (Ruling A32): when another `directory_changed` / sync request arrives while a round holds the lock, this round removes nobody (audit `partialReason = changed_during_sync`), and the follow-up round that runs afterwards does the removal. When a manual sync meets an occupied lock, it also records a flag and the follow-up (trigger source `changed`) completes it, so that round is still subject to A17.
  - **Exclusion list** (Ruling A20 / A24): when an admin removes someone manually or the person leaves, an exclusion record is written for every directory extension enabled for that org, and sync no longer adds the person back until someone rejoins them manually.

## Testing

The fake servers are all in `@capybara-hq/testing`:

| Fake server | Plays | Constructing inbound events |
|---|---|---|
| `startFakeChannelServer()` | a generic fake IM: NDJSON long connection, `/send` `/update` `/send-file` (dedup by `idempotencyKey`; `sentFiles` / `duplicateFiles`, `failNext("/send-file")`), OAuth (including PKCE), directory `book(key)`; counts the peak number of concurrent long connections per connection | `fakeDm`, `fakeGroupMessage`, `fakeCardAction`, `fakeDirectoryMember`; `push(connectionId, event)` |
| `startFakeSlack()` | Web API, Socket Mode (records `acks`), Sign in with Slack (RS256 ID token, `tamperNextIdToken`), `users.list`, external uploads (`files.getUploadURLExternal`, `POST /upload/<id>`, `files.completeUploadExternal`; recorded in `files`); `failNext` injects platform errors / 429, `failNext("upload", …)` / `delay("upload", …)` reach the upload POST | `slackDmEvent`, `slackMentionEvent`, `slackBlockAction`, `findSlackButton` |
| `startFakeLark()` | OpenAPI, long connection (the SDK's protobuf frames, runs the real `WSClient`, records `acks`), OAuth + PKCE, department / user pagination, uploads (`im/v1/images`, `im/v1/files` with `image_upload` / `file_upload` failure names; recorded in `uploads`); `failNext`, `hideUserStatus` | `larkMessageEvent`, `larkCardAction`, `findLarkButton` |
| `startFakeOAuthServer({ oidc: {} })` | A generic OAuth server with an OIDC mode for identity-source tests: RS256 `id_token` with the authorize `nonce`, `GET /jwks` (`jwksUrl`), `queueLogin(claims)`, `issNext(iss)`, `tamperNextIdToken(claims, { foreignKey?, kid? })`; `refreshTokenOnlyWith` (see writing-connectors) | none |
| `startFakeTelegram()` | Bot API (`getMe`, `getWebhookInfo`, `getUpdates` long polling with offset confirmation, `allowed_updates` and 409 on a webhook or a second concurrent poll, `sendMessage` / `editMessageText` with the 4096 and not-modified errors, `answerCallbackQuery`, multipart `sendPhoto` / `sendDocument` with the 1024 caption limit and empty-file refusal; the file is on the message's `file`), several bots, `pollerPeerPorts`; `failNext` injects error envelopes with `retry_after` / `migrate_to_chat_id` | `telegramPrivateMessage`, `telegramGroupMessage`, `telegramCallback`, `findTelegramButton`, `telegramWebhookHeaders`; `push(update, token?)` |

- **Kernel tests** run on `fake-im` and the small fixtures: inbound and dedupe (`packages/kernel/test/channels/inbound*.test.ts`), outbound (`outbound.test.ts`, `outbound.dual.test.ts`), features and card fallback (`features.test.ts`, `cards.test.ts`), file delivery (`file-delivery.test.ts`, `outbound-files*.test.ts`), sub-agent cards (`outbox-delivery.test.ts`), the supervisor, roles and sharing (`supervisor*.test.ts`, `supervisor*.dual.test.ts`), webhooks (`webhook*.test.ts`). The first acceptance segment `m4-segment1.dual.test.ts` runs every kernel behaviour with `fake-im` through `createDualReplicaHarness`: one long connection only, takeover after killing the holder, a redelivered message processed once, streaming replies / approval card clicks / card updates / the final reply each delivered once, and the same identity row from web login, directory sync and a direct message.
- **The official extensions' tests** (unit, dual-replica through a real kernel, same identity row, live platforms) live in capybara-hq/plugins and use `startFakeSlack` / `startFakeLark`, the webhook signers and `socketPeerPorts()` + `pidOwningLocalPort` from `@capybara-hq/testing`; changing those helpers changes their tests. The manual live part is in `docs/superpowers/plans/m4-live-acceptance-checklist.md`.
- A new fake extension for a kernel test: copy `fake-im` (`packages/testing/fixtures/extensions/fake-im`; its `src/index.ts` exports `makeFakeImChannel`, `fakeImIdentitySource`, `fakeImDirectory` for test extensions that need one part).
