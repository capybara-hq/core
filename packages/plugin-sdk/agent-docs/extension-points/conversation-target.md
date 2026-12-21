# Authoring: extension point conversation-target

<!-- generated:extension-point -->
- Name: `conversation-target` (a ref is `conversation-target@<major>`)
- Runs conversations on a person's own devices (a local coding agent) and mirrors them into Capybara.
- Providers: several
- Enabled per org: yes
- The kernel resolves and invokes implementations.
<!-- /generated -->

Contract: ConversationTarget (`conversation-target.ts`), with the external-conversation methods of `ctx.conversations` (`agents-ctx.ts`)

A provider lets people start and continue conversations with an agent that runs on one of their own devices, and mirrors that agent's work into Capybara. Implement `ConversationTarget`: `targets` lists what the person can start (a `key` matching `^[a-z0-9][a-z0-9-]{0,62}$`, a label, and per personal device the models, efforts, modes and defaults), `start` begins a conversation with its first message, `send` adds a later one (`interrupt` asks to stop the current turn first), `answer` delivers the person's pick for an `external_request`, `stop` ends the current turn, and `deleted` tells the target to release what it holds. Every call carries `orgId`, `accountId`, the effective `config`, an abort `signal` and `person`: the kernel's handle of the person, live only during the call. Combine it with the call's `deviceId` into a `DevicePersonScope` to reach that person's host services; a handle kept past the call is refused.

Deduplicate `start` and `send` by `messageId` and `answer` by `requestId`. Return void on
acceptance. Only a definite rejection before accepting a send or answer may return
`{ code: "tree_gone" }`. Validate that value with `parseConversationTargetResult`.
An error message, malformed reply or timeout cannot establish rejection. Never replay
accepted or uncertain turns. A stale answer closes the request and never relaunches.

Only the kernel may choose a new launch. For a definitely rejected send it first fences
the original tree and confirms its stop. It may then evaluate fresh admission once for
the same `messageId` and a new `treeId`. Retain the previous initiator after tree death.
Require explicit owner takeover after delegated work, owner review for an elevated
person launch and a current grant for every agent launch.

To show a target icon, return a key in `ConversationTargetInfo.icon`. Declare the key under
`icons` in `plugin.json`, with a path such as `"./assets/code.svg"` or a variant pair
`{ "light": "./assets/code.svg", "dark": "./assets/code-dark.svg" }`. A single path works in both
schemes. Up to 32 keys matching `^[a-z0-9][a-z0-9-]{0,63}$` are allowed. Each file must be an SVG or
PNG of at most 64 KiB. Invalid icons, including URLs and inline data, are discarded. The target stays available with a neutral avatar.

Mirror the target's work with `ctx.conversations`, which a provider gets without `permissions.conversations`: `appendExternal` appends `ExternalEvent`s (`external_message` from the assistant, `external_notice` with a stable `noticeId` and a viewer-localized `code` (one of `EXTERNAL_NOTICE_CODES`, no text or parameters), `external_activity` with a status of `running`, `done` or `failed`, `external_request` with the options the person picks from, `external_request_closed` closing a request the target no longer needs an answer to (use `restarted` for a service restart, `stopped` for a stopped session, `turn_ended` for a completed turn, `superseded` for a replacement request, `cancelled` for cancellation and `expired` for an elapsed deadline. The kernel resolves the inbox item and refuses later answers. Closing an unknown or answered request does nothing), `external_turn` ending a turn as `ended` or `failed`), `setExternalState` sets `running`, `waiting`, `idle` or `ended`, and `await ctx.conversations.streamExternalText(…)` acknowledges publication in conversation order (catch rejection on refusal, overload or unavailability). It sends a live hint whose `text` is the full partial text so far (it may be lost; the final text goes through `appendExternal`). The kernel writes the person's own messages and their answers to requests; the extension never appends them. Keep ids stable (`messageId`, `activityId`, `requestId`) so a repeated append updates, not duplicates. Limits (`EXTERNAL_EVENT_LIMITS`): at most 50 events per call, 64 KiB for a `text` or `detail`, 200 characters for a title; `parseExternalEvents` checks them.

For a failed `external_turn`, send a `code` from `EXTERNAL_TURN_FAILURE_CODES`. People see a localized
summary. An optional `diagnostic` is plain text behind a details toggle for conversation viewers.
Remove credentials, prompts and private data before sending it. The parser masks common credentials
and the kernel also masks registered secrets. A diagnostic over 1024 UTF-8 bytes before or after
redaction is dropped without losing the terminal state or code. Keep diagnostics out of prompts,
peer reads, notifications, push payloads, audit records and logs.

The deprecated `error` field is for historical reads only. Both `parseExternalEvents` and
`appendExternal` reject new failures without a recognized code and reject any turn carrying
`error`. An ended turn carries neither a code nor a diagnostic. Stored failures remain readable.

Publish one `tree_ended` notice per terminal tree through the durable epoch and cursor
outbox after persisting the tombstone, cancelling queued turns, closing requests and
verifying descendant exit. Idle and ordinary turn endings do not qualify. Include
`service`, `placementId`, `treeId` and one of `exited`, `expired`, `interrupted` or `failed`
in `reason`. Optional `error` is a user-safe summary of at most 1,024 UTF-8 bytes. Omit
prompts, credentials and process output. Render sanitized text as plain text.

Match the authenticated org, device, service, placement and conversation to an existing
tree. Ignore stale and duplicate notices. End further turn admission for
that tree. A stop remains owed until the exact `stopTree` reply for the original binding.

For local agents, use `TargetOption.launch` for an agent and mode. Check the pair with
`localAgentModePolicy`. A person can request a mode change by stopping the old tree and
approving a fresh launch. Every agent turn needs a current grant for the live tree, even
in a non-elevated mode. The kernel derives the initiator. Never supply it in request JSON.

Read `localAgentSpecs()` for the reviewed modes of Claude, Codex, Antigravity, Copilot,
Qwen and Kimi. People and agents can select the same modes. An agent's live grant must
cover the exact kind, mode and root. Never substitute an unsupported mode or raise the
granted tier. People default to a read-only or asking mode. Agents default to the full
mode only if granted, and need an explicit choice on tools without one.

The tiers in increasing order are `read-only` (planning and reading), `ask` (confirm
writes and commands), `edits` (working-directory edits), `auto` (conditional approval)
and `full` (no prompts). Tell the owner that work below `full` “may need your confirmation”.
Only a person's `full` launch needs elevated owner review. Check behavior by tier, since
Kimi's `yolo` is `auto` and its `auto` is `full`.

Compare the SHA-256 of `canonicalLocalAgentMode(kind, mode, tier, native)` for the actual mapping with
`ServiceAdmission.modeDigest` before launch. A new kind or mode requires a reviewed SDK
change with vendor documentation and real-machine evidence for its tier.

Check `device.restartingHostServices.includes("agents")` on the result of
`ctx.deviceAccess.personalDevices`. It lists only your declared host services by bare
name from the seal until replacement readiness, even while offline. It is empty during
normal first start and outside rotation. If rotation races the check, `ensureHostService`
or `hostRequest` may throw `DeviceAccessError` with code `host_service_restarting` before
dispatch. Show “Restarting the local agent service…” and refresh status. Keep permission
prompts for missing consent. Never replay turns or report `tree_gone` based on rotation.

For display, `lastSeenAt` is the enrolled machine's last contact in UTC (ISO 8601).
A running entry in `hostServiceStarts` reports the version of its starting revision.
Both fields can be null. Never substitute the device program or current plugin version.

Each `external_request` names its admitted `treeId` and `turnId` (the turn's message id).
Use `TargetOption.answer` to distinguish `allow`, `allow-session`, `deny`, `cancel` and
`choice`. Only the owner can answer a live request. IM permits denial only. Match the
offered option, request, turn, tree, placement and conversation before sending an answer.

A provider receives the messages people send to their local agents, so approving it is marked sensitive.

See `extensions` for the rules every extension follows.
