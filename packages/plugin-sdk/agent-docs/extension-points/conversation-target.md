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

Calls arrive at least once. `start` and `send` are idempotent by `messageId`, `answer` by `requestId`: a repeat must not run the message or answer twice. A method resolves once the target accepted the work; the answer arrives later as events.

Mirror the target's work with `ctx.conversations`, which a provider gets without `permissions.conversations`: `appendExternal` appends `ExternalEvent`s (`external_message` from the assistant, `external_activity` with a status of `running`, `done` or `failed`, `external_request` with the options the person picks from, `external_request_closed` closing a request the target no longer needs an answer to (reason `cancelled`, `expired` or `superseded`: the turn was stopped or interrupted, the process restarted; the kernel resolves its inbox item and refuses later answers, and closing an unknown or answered request does nothing), `external_turn` ending a turn as `ended` or `failed`), `setExternalState` sets `running`, `waiting`, `idle` or `ended`, and `streamExternalText` sends a live hint whose `text` is the full partial text so far (it may be lost; the final text goes through `appendExternal`). The kernel writes the person's own messages and their answers to requests; the extension never appends them. Keep ids stable (`messageId`, `activityId`, `requestId`) so a repeated append updates, not duplicates. Limits (`EXTERNAL_EVENT_LIMITS`): at most 50 events per call, 64 KiB for a `text` or `detail`, 200 characters for a title; `parseExternalEvents` checks them.

For local agents, use `TargetOption.launch` for an agent and mode. Check the pair with
`localAgentModePolicy`. A person can request a mode change by stopping the old tree and
approving a fresh launch. Every agent turn needs a current grant for the live tree, even
in a non-elevated mode. The kernel derives the initiator. Never supply it in request JSON.

Each `external_request` names its admitted `treeId` and `turnId` (the turn's message id).
Use `TargetOption.answer` to distinguish `allow`, `allow-session`, `deny`, `cancel` and
`choice`. Only the owner can answer a live request. IM permits denial only. Match the
offered option, request, turn, tree, placement and conversation before sending an answer.

A provider receives the messages people send to their local agents, so approving it is marked sensitive.

See `extensions` for the rules every extension follows.
