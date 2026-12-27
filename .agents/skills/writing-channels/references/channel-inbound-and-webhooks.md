# writing-channels: Channel inbound, setup guides, and webhooks

Part of [SKILL.md](../SKILL.md).

## `channel@1` inbound, setup guides, and webhooks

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
