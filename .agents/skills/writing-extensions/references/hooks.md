# Writing extensions: Hooks (ctx.hooks)

Part of [SKILL.md](../SKILL.md).

### Hooks (`ctx.hooks`)

`ctx.hooks.on(mount, handler, { mode })`, only during `setup`, on mount points declared in
`permissions.hooks` (and, for `mode: "policy"`, in `permissions.policyHooks`). Hooks observe or deny;
they never rewrite a request or a result. They fire only for organizations that enabled the extension,
in chat and sub-agent conversations. `model.request` and `usage.report` also cover calls outside
conversations, including model requests in eval replays. Payloads are deep-frozen copies.

- **Registration.** The five mount points are `model.request`, `model.response`, `tool.preExecute`,
  `tool.postExecute` and `usage.report` (`HOOKS_AVAILABLE`); `session.*` and `agent.preStep` still
  validate in a manifest but cannot be registered. `ctx.hooks.on` throws when called after `setup`,
  for a mount point that is not available, with a handler that is not a function, without a `mode`
  of `"observe"` or `"policy"`, or with `mode: "policy"` on a mount outside `model.request` /
  `tool.preExecute`. A mount missing from `permissions.hooks`, or a policy hook missing from
  `permissions.policyHooks`, throws `ExtensionPermissionError`; `check:extension-permissions` reports both
  as `perm-hooks`. Hooks are sensitive at review (they see conversation content).
- **A person's forked skill is not a tool call.** When a person invokes a `context: fork` skill
  (`/name`), the kernel dispatches the sub-agent itself (phase D spec §6.2): there is no `Agent` call,
  so `tool.preExecute` and the owner's `Agent` tool policy do not see it (by design). The child's own
  model steps and tool calls are hooked as usual. A hook point for person-initiated dispatches is
  planned for later.
- **Order.** Policy hooks of several extensions run serially by extension name (registration order within a
  extension); the first deny, error or timeout stops the chain. `hooks.timeoutMs` (hot) limits every
  hook call, including each `usage.report` call.

- **Policy hooks** (`model.request`, `tool.preExecute`) run serially by extension name before the call;
  `{ deny: reason }`, an error or a timeout (`hooks.timeoutMs`) blocks it. The model sees your reason
  (sanitized, at most 500 characters) or a generic sentence for an error or a timeout; the raw error
  goes only to the `hook.denied` audit row.
- **Policy hooks fail closed.** While your extension is enabled and approved, and its live grant
  lists a mount in `permissions.policyHooks`, a replica where it is not loaded (setup failed, pending
  configuration, import failed, unloaded for a dependency) denies every call on that mount for
  organizations that enabled it, with the generic reason `The <plugin> policy check is unavailable`.
  The `hook.denied` audit row has `notLoaded: true`, and the replica logs a throttled warning naming
  the extension; fix it from the extension's status in the admin console. Observe hooks of an extension that
  is not loaded are simply skipped. So declare `policyHooks` exactly for the mounts you register
  policy hooks on.
- **Observe hooks** are fire-and-forget (the call never waits), capped at 64 in flight per extension and
  replica (extra calls are dropped), and also run for denied calls. Their verdicts, errors and
  timeouts are ignored (throttled warnings).
- **Denials are logged.** A denial writes a `hook.denied` audit row (with the raw error for an error
  or timeout) and, on a tool call or a model step, a `hook_denied` event in the conversation log; it
  is sticky: a resumed or retried step or call is denied again without rerunning the hooks. An abort
  (the user stopped the run) is never a denial.
- **`model.request`** fires at the model provider boundary in `runtime/providers.ts`
  (`check:model-provider-calls`). The hook fires once per attempt of a step
  (`purpose: "step"`), once per compaction
  call (`purpose: "compaction"`, `attempt` 1) and once per conversation title call (`purpose:
  "title"`, `runId` "", `step` 0, `attempt` 1): compaction and titles send conversation content to a
  provider, so DLP and budget policies see them too. A denied compaction only skips compaction (the
  step's own request then meets your hook); a denied title call skips the title, uses up that
  attempt and is recorded only as a `hook.denied` audit row (`detail.purpose: "title"`, no
  `hook_denied` event: it is not a run step). The payload's request carries **no media bytes and no attachment
  ids**: every image or document block is a placeholder
  `{ type: "media_omitted", kind, mediaType, size }`.
- **Local conversation titles.** The SDK reserves `conversationKind: "local"` for
  `purpose: "title"` on `model.request`, `model.response` and `usage.report`. These payloads carry
  the owner's `orgId`, `accountId`, `conversationId` and an empty `runId`. They omit `agentId`,
  `agentVersion` and `parent`. The request and response have `step: 0` and `attempt: 1`.
  The usage report bills the platform's title call separately from the local tool's own usage.
  This contract alone does not enable the runtime to send local title calls.
- **Organization-scoped requests.** Evals have no live conversation identity. Compaction,
  command or site-access review, vision, web extraction and image generation also use this scope
  when live conversation identity is unavailable. These payloads keep the request's purpose,
  `orgId`, `provider` and `model` and omit `accountId`, `agentId`, `agentVersion`,
  `conversationId`, `runId` and `parent`. Chat request payloads still carry `step` and
  `attempt`. Extension image and embedding requests identify the calling extension and its
  declared purpose.
- **`model.request` for embeddings.** An extension's `ctx.models.embed` call fires `model.request`
  once per call, after the org's model is resolved and before the first batch is sent, so DLP sees
  the texts sent to embedding vendors (`packages/kernel/src/models/embeddings.ts`). The payload is
  an `EmbeddingRequestHookPayload`: `purpose: "embedding"`, `orgId`, the calling `extension`, its
  `embeddingPurpose`, `provider`, `model`, `input` (every text of the call, before batching),
  `dimensions?` / `inputType?` as the extension gave them, and **no conversation fields**
  (`accountId`, `agentId`, `agentVersion`, `conversationId`, `runId`, `parent`, `step`, `attempt`,
  `request` absent). Narrow `ModelRequestHookPayload` on `purpose` before reading `request` and
  handle absent conversation fields in organization-scoped requests. A denial (deny, error,
  timeout, not loaded, needs config) makes `embed` reject with the `ApiError` `code: "model.hook_denied"` (403) (message
  `Model request blocked by the "<plugin>" policy hook: <reason>`), sends nothing, records no usage
  and writes one `hook.denied` audit row (no actor, `target` the calling extension,
  `detail.purpose: "embedding"`); there is no `hook_denied` event. Left uncaught, it answers 403
  `model.hook_denied` from an extension route (`http/plugin-dispatch.ts`, generic message: a route
  may be public, so the policy extension and its reason are not echoed), and from an
  extension tool it becomes the tool result with the denial text (`tools/pipeline.ts`), never a 500
  or a generic tool failure. A call with no input fires
  nothing. `model.response` does not fire for embeddings (usage goes through `usage.report`).
- **`model.response`** fires after a sent call finished or failed (step attempts, compaction and
  title calls). It does **not** fire for a call the user aborted mid-stream, nor for a call that was never
  sent (denied, or failed before sending); pair it with `model.request` accordingly.
- **`usage.report`** gets every logged `usage` event at least once (owed in the outbox with the event, through the queue `cap-kernel-usage-report`; retries on any replica), so the
  handler must be idempotent by `eventId`; usage logged while no enabled extension declared the hook
  is never reported later; `purpose` tells a step call from a compaction call or a
  conversation title call (`title`: no run, `runId` ""); all are billed, and a title call that
  failed after sending reports its estimated usage. An extension's `ctx.models.embed` call is
  reported too, with `purpose: "embedding"`, `eventId` the `model_usage` row id, `extension` set and
  no conversation fields (`accountId`, `agentId`, `conversationId`, `conversationKind`, `runId`
  absent): handlers must accept their absence. Targets come from deployment state and organization enablement. An extension that is
  loaded but registered no `usage.report` handler is dropped as a target, and a target still
  undelivered on the last attempt is dropped only when it is definitely unservable (replicas report
  it, none has it loaded or still serves an older version). A drop is never silent: the job ends
  failed (kept, capped) with the dropped extensions in its failedReason, plus a throttled warning,
  even when the drop happened on an earlier attempt; its `pending` then lists only the dropped
  extensions, so a manual retry of the job reaches them and never the extensions already served.
  Declare `usage.report` only when you always register the handler.
- **Lifecycle hooks** (`org.member_removed`, `agent.deleted`, `org.deleted`; `LIFECYCLE_HOOKS`, `extensions/lifecycle-hooks.ts`) are observe-only notices that something was removed, delivered **at least once**: the deleting transaction owes one outbox job per subscribing plugin (`OutboxService.add`, job `lifecycle`, queue `cap-kernel-lifecycle`; retries on any replica, 15 attempts from 2 s), so handlers must be idempotent. They are delivered **regardless of org enablement** and of the org's config validity (the extension may hold data for an org that has since switched it off), and the handler's `call.config` is the platform deployment config, never an org's effective config. A delayed `org.member_removed` (retried for up to about 18 hours) can arrive after the member rejoined the org, so a handler deletes only what belongs to that membership's data scope and tolerates the late notice (e.g. skips data written after a rejoin time the plugin keeps).
- **`run.lifecycle`** (observe-only; `extensions/run-lifecycle-owe.ts`, collaboration spec §4.8) tells the plugin what happened to a run of a conversation whose `subject.source` is that plugin: `started`, `waiting` (`waitingOn` `approval` or `input`; sub-agent waits are not announced), `resumed` (that person's wait cleared and the run continues; owed in `RunResume.resumeIn`, one per wait), `finished` (completed), `failed` and `aborted` (stopped by a person or the kernel), and `offer_declined` for directed work the kernel did not run (`reason` `declined`, `off`, `paused`, `expired` (the sweep expired the open offer after seven days) or `undelivered` (routing was refused because automations are off in the org, the audience is unavailable, or the type is not directed); no run, no conversation, `accountId` and `agentId` are the event's audience, `eventId` and the emitter's `dedupeKey` name the event so a plugin can tell a stale decline from one for its latest event). It is owed in the changing transaction (outbox job `hook-run-lifecycle` on `cap-kernel-lifecycle`, deterministic ids per run and phase) only when the plugin declares it in `permissions.hooks` and is enabled in the org (checked again at delivery: a plugin switched off since is dropped with a log line), so it is delivered **at least once**, after the commit, and handlers must be idempotent; treat it as a hint. `call.config` is the org's effective config; a handler that fails never affects the run, and the payload carries ids only. A compaction run is not announced.
- **`tool.preExecute`** runs after the tool policy and approval and before `tool_call_started`; a
  denial becomes the call's `tool_result` (text `Tool call blocked by the "<plugin>" policy hook:
  ...`). **`tool.postExecute`** gets the result as the model sees it (after output spilling), and is
  observe-only.
- **Sub-agents.** A sub-agent's model and tool calls fire hooks like a chat's, with `agentId` /
  `agentVersion` of the agent whose definition it runs and `parent: { conversationId, runId,
  callId }` (the parent conversation, its run and the `Agent` call that dispatched it; for a
  person's forked skill invocation `callId` is `skill-<seq>`, which matches no `tool_call`); a
  parent's own calls carry no `parent`. Its `usage.report` payloads say `conversationKind: "chat"` (the union
  is not widened) and carry the same `parent`, so a meter can attribute a sub-agent's tokens to the
  parent run and still dedupe by `eventId`. The parent's `Agent` call fires `tool.preExecute` (deny
  it to refuse a dispatch; the input includes `subagent_type`) and, once the sub-agent finished,
  `tool.postExecute` with its result. A policy denial inside a sub-agent fails only that sub-agent.
- **Evals.** Judges and both replay modes run `model.request` policy hooks with
  `purpose: "eval"`. The organization-scoped payload includes the request, provider, model,
  step and attempt. A denied request is recorded as `hook.denied` with `detail.purpose: "eval"`
  before any provider call. Single-step and judge denials audit the eval result. Full-run replay
  also logs its denial in the replay conversation and reports usage with `conversationKind: "eval"`.
- **`context@1` providers** (`ContextProvider`, `plugin-context.service.ts`, `runtime/context/plugin-context.ts`; memory spec §6) add text to the model's context at run start. They are called only in `chat` conversations (not eval replays or sub-agents), once per run, for orgs where the extension is enabled with valid config, with the effective org `config`. A call fails open: it is limited to `CONTEXT_LIMITS` (2 s, 32 KB), and a timeout, error or oversize result adds nothing. The text goes into the log as a `plugin_context` event (no `DriftReason`) only when its hash differs from the last one recorded for that plugin; a provider loaded on a replica that no longer serves the org yields an empty event (not when its status could not be read, and not when the plugin is not loaded on this replica), so the text is dropped rather than stale.
- Hooks live on the extension instance: an upgrade or disable drains in-flight hook calls like tool
  calls. Revoking a policy hook mid-call denies the protected action without retrying.
- **Policy decisions (catalog 14).** Both execution modes enforce the same return contract.
  In isolation the child sends an explicit allow reply only for a successful void return.
  A missing handler or decision, a malformed or late reply, failed admission, lost authority
  or child exit denies the action. The hook timeout includes admission and final confirmation.
  Policy groups keep one warm lane within capacity and authorization limits until a full
  demand window passes without work. Explicit configured floors still apply. Isolated inputs over 16 KiB use a read-only handle scoped to one
  invocation (8 MiB each, 256 MiB per replica). A decision must fit in 16 KiB. The host never
  falls back to executing the revision in process.
