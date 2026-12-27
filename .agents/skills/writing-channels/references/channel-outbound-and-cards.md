# writing-channels: Outbound delivery, files, cards, and automations

Part of [SKILL.md](../SKILL.md).

## `channel@1` outbound, files, and automations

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
