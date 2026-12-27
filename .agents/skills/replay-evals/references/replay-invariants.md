# replay-evals: Replay Invariants

Part of [SKILL.md](../SKILL.md).

## Replay invariants (read this first)

**The event log is the single source of truth**: any model request can be reconstructed from "the log + the agent version". Replay reads only the case snapshot and never changes the original conversation's log.

- `reconstructRequest` (`evals/reconstruct.ts`) shares `assembleModelRequest` (`runtime/model-call.ts`) with the runtime,
  and all its inputs come from the log: the `model_call` event records `toSeq`, `absorbedUpToSeq`, `params`, `toolChoice`, `maxOutputTokens`,
  `mediaBudgetBytes`, the sequence of tool specHashes and the system fingerprint; tool definitions are fetched from the snapshot by specHash.
- **Zero drift holds for logs written by the current format; no frozen copies before 0.1.0** (maintainer ruling 2026-11-16: no
  compatibility of any kind before the first release, including replay of release-candidate logs). There are no recorded
  fixtures and no frozen copies of old model-visible texts: a text change simply renders the new text for every log. The
  event schema requires what the runtime always records on a `model_call` (`tools`, `params`, `absorbedUpToSeq`,
  `maxOutputTokens`, and `media` with `mediaBudgetBytes` when the request has media), so readers never guess a missing one;
  migration 0143 filled rows logged before a field existed with the values the old readers assumed.
- **Run the zero-drift tests before and after changing request building**: `packages/kernel/test/evals/reconstruct.test.ts`
  ("baseline zero drift": multi-step tools, `ToolSearch` loading, approval resume, skill catalog snapshot, reminders, mid-run
  messages, compaction, images / placeholders, and so on; it reconstructs from logs produced by real runs on the current code and
  requires `drift` to be empty and the reconstructed request to equal the one sent to the model at the time).
  Run from the repo root: `pnpm exec vitest run packages/kernel/test/evals/reconstruct.test.ts`.
  Besides deep equality it compares what a provider renders (system, messages, tools) byte for byte, key
  order included: tool definitions are read back from `tool_specs.spec_text` (the JSON as sent), never
  from the jsonb `spec`, which reorders keys (a reordered schema is a different prompt and misses the
  prompt cache, as the prompt suggestion's side request did).
- **Any new model-visible input must go into the log** (written into an event or the `model_call` record); request building must not read PG / config / the clock on the spot.
  Also add a matching reason to `DriftReason` (`reconstruct.ts`, and add it to `DRIFT_ORDER` in order) when it can differ between the recording
  and a reconstruction (a candidate changes it, or it can't be fetched at reconstruction), and add a case to the "drift reasons" group in `reconstruct.test.ts`. Existing reasons: `system_hash`,
  `tools_changed` (baseline check only), `tool_spec_missing`, `definition_missing`,
  `subagent_changed` (child cases, see "Sub-agents"), `permission_profile_changed`, `device_sandbox_changed` and `device_rules_changed` (see "Recorded permission context" below), `params_changed`, `model_switched` (see below), `media_missing`, `media_changed` (baseline check only), `context_fit` (context compaction spec §4.9), `run_outcome_note` (see "Run outcome notes" below), `tool_recovery_changed` (see below), `tool_unmatched` (full-run replay).
- The runtime (request building, the loop, waits) lives in `packages/kernel/src/runtime`. An agent's `instructions` is derived from its
  `instructionFiles` on save.
- The history sent to the model is append-only; model-visible text that appears in replay (such as `REPLAY_NO_RECORDING`) is always English.
- Display-only `tool_result` fields: request building reads only `callId` / `content` / `isError` (plus `loadedTools` for the loaded set),
  so `display` (the bilingual summary), `view` (UI refresh B: `command` exit code and description, `edit` line diff, `read` range, `guard` for a read-before-write refusal)
  and `review` (the command review's decision, below) never reach a request, are not in compaction records and need no
  `DriftReason`. A tool's input schema change (such as `Bash`'s required `description`) needs none either: definitions
  are fetched from the snapshot by the recorded specHash.
- **Command recovery** (#1556): when a resumed call has a durable result, the runtime logs it as an
  ordinary `tool_result`. Its content and error flag replay unchanged, so it needs no separate reason.
  When the outcome is unknown after dispatch, the runtime records `recovery: "uncertain"`, `isError: true`
  and `UNCERTAIN_COMMAND_TEXT` from `runtime/context/pairing.ts` in the result payload. The model sees
  the recorded content and error flag. The marker lets replay detect a changed warning or error flag.
  Both faithful cases have zero drift. A mismatch on a marked result reports `tool_recovery_changed`
  before `tool_unmatched`. Check only the request's bounded history after the latest summary's covered
  range. Full-run replay checks the source run's requests and copies the marker and result verbatim on
  a match. Neither replay path looks up a live command or retries it. See `reconstruct.test.ts` and
  `run-replay.test.ts`.
- **The command review's record** (auto mode spec §5.4): `tool_result.review` says who decided a `Bash` / `Write` /
  `Edit` call (the rule table, the classifier, or the person through a `command` approval) and the rule and reason.
  Display only: request building reads only `callId` / `content` / `isError`, and a replay renders the recorded result,
  so a denied, allowed or held command needs no `DriftReason`; a resumed `command` approval replays from its recorded
  result and is never reviewed again (`RecordedToolPipeline` never executes or reviews a tool). The permission side of
  the record (`decisionSource`, including `full-access` for an auto-grant, and `crossing`: `directory` / `host` /
  `outside-sandbox` / `sensitive`) and the `permission_reviewed` event are display and audit only too: replay uses the
  recorded decision, never today's settings or profile, and needs no `DriftReason`. The review's own
  classifier call fires `model.request` / `model.response` with purpose `review` and writes a `usage` event with
  the same purpose — neither is model-visible, so neither needs a `DriftReason`. The same holds for the tool
  review and its `tool_ask_decided` event (an automatic decision on a tool ask: Auto or the review model):
  display and audit only, listed beside `permission_reviewed` in `runtime/context/build.ts` and
  `compaction.ts`; its usage event is keyed `usage_review_tool:<runId>:<callId>` (a `Bash` call reviewed
  both as a tool ask and as a command keeps both usage rows). A resume reads the recorded event and a
  replay never reviews.
- **`tools_changed`** (tool naming spec §9.1): written before a step's request when its resolved tool set differs from the
  previous request's (last `model_call` `tools` + `catalog`, plus later `tools_changed`; a call with `toolsOmitted`, whose model
  has no tool support, is skipped); never before a conversation's first request. `model_call.request.toolsOmitted` is recorded by
  `assembleModelRequest`, never inferred from the reminder text, and is not model-visible. Rendered as a system message at its
  position, dropped once a summary covers it. In the log, so no `DriftReason` (the `tools_changed` DriftReason is a different
  thing: a baseline whose rebuilt tool sequence differs from the record).
- **`cacheTtl`** (idle compaction spec §9.2): `model_call.request.cacheTtl` is a recorded transport option, not
  model-visible, so no `DriftReason`. Each rung picks it for its own model from `promptCache.longTtl`
  (`runtime/context/cache-ttl.ts`: off → absent; on → the smallest declared option ≥ 1800 s; an absent, invalid or `none`
  declaration → absent). A baseline sends the recorded value while the model still offers it (else omits it); a candidate
  recomputes it with `selectCacheTtl(model.cache, recorded !== undefined)`. A full-run replay recomputes it from the
  org's current `promptCache.longTtl` (like the compaction settings). Hook payloads never carry it (`hookRequestOf`).
- **`device_paths`** (devices spec §13.1, ruling R22): the first sandbox tool call of every conversation
  (cloud included, default roots included) appends `device_paths { roots }` to the calling conversation, and a later
  call appends it again whenever the held instance's roots differ from the latest recorded ones (back to the defaults,
  A → B → A too); one indexed read per call (migration 0094), idem `device_paths:<hash>:<previous event seq>`.
  Always before the call's result; rendered at its position as a system line (`devicePathsText`, so after that
  step's tool results), the latest one again right after a summary that covers it, left out of the compaction
  transcript. In the log: no `DriftReason`; old logs have none and rebuild byte for byte. Full-run replay:
  `recordedCalls` marks every recorded call from the step where one was logged onward (`devicePaths`), and
  `RecordedToolPipeline` appends it before a matched call's result when the eval conversation's latest differs.
- **Recorded permission context** (permission context replay spec
  `docs/superpowers/specs/2026-11-16-permission-context-replay-design.md`): `permission_context { payload:
  PermissionContextV2 }` and the marked `device_paths` branch (`permissionContextVersion: 1`) render at their
  position, the latest covered ones again after a summary, and `model_call.request.permissionContext` (`{ version,
  contextSeq, hash, sandbox? }`) records the rendered contributions; absent when no context was recorded.
  Context version 2 (approval-only profiles spec
  `docs/superpowers/specs/2026-11-19-approval-only-profiles-design.md`) adds the device `sandbox` block, the same
  under every profile and present only on a supported context; Full access may record a scoped sandbox. Its text
  (`runtime/context/permission-profile.ts`) states the sandbox once, then the approver per crossing kind; the
  escalation clause (`sandbox: "escalated"`) only where escalation is available (operation boundary,
  `outsideSandbox`, interactive). A supported context without a block (the producer before it records one) keeps the
  profile-level policy line. `sandbox` in the metadata is the canonical hash of the located context's block, absent
  when it has none. Migration 0210 materializes the former reader's rewrites in PostgreSQL.
  The migration updates a stored sandbox digest only when it matches the old location-bearing
  object at the call's actual context locator. The recorder, request builder and replay validate
  the current schemas directly.
  `permissionContextHistory` rejects an invalid permission context or device-path event
  (`RecordedPermissionContextError`), including one covered by a summary. In a case snapshot that is
  `eval.snapshot_invalid` (422), never a provider error. `permission_profile_changed` (after
  `subagent_changed`): a request's recorded metadata cannot be reproduced from its own bounded range
  (`min(toSeq, callSeq - 1)`); a normal profile change is recorded input, zero drift.
  `device_sandbox_changed` (right after it): the sandbox block the snapshot rebuilds for a request differs from the
  one its recorded metadata names (usually reported together with `permission_profile_changed`); a sandbox change
  between runs is recorded input, zero drift for a baseline and a candidate alike.
  `device_rules_changed` (right after it): a device with an owner (device model simplification spec
  §6.2) records its sandbox block with `owner: true` and the owner rules' writable directories in
  its scope; the request metadata names their hash (`permissionContext.rules`), and a snapshot that
  rebuilds other rules reports it. An approved directory between requests is recorded input.
  **Request boundary** (`runtime/model-call.ts`, spec B2): every agent-history request construction of the
  attempt ladder (a retry, a fallback, the rebuild after a forced compaction, wrap-up) first awaits
  `ModelStepDeps.permissionContext.beforeRequest` and then rereads the complete log once; without the port there is
  no call and no reread (old requests build byte for byte). A revoked execution keeps its identical
  `ExecutionRevoked` (checked before the abort); every other callback or refresh failure is a named no-send
  `run.permission_context_*` run error, never a provider error or fallback. Compaction, title, review and
  extraction calls get no permission context. **Live producers are on** (the paired activation, device
  protocol 4): `RunSteps` always wires the recorder (`PermissionContextRecorder`) and `BuiltinTools` the managed
  device writer (`ManagedDeviceContextRecorder`). An agent run records a context before its
  first request, including when its device is unavailable or unsupported, and again whenever its
  facts change. Request building uses only those recorded facts. `reconstruct.test.ts` covers a
  provisioned device and a profile change between runs. Builtin integration cases bind a cloud
  device on device-fake with permission support v2 (`bindFreshCloudDevice`).
  Before changing a released reader, retain the exact before/after request in a migration test.
  Migration 0210's fixture covers its former reader's normalization and the summary boundary.
  **The 9.6 group** (run sequentially, 2 workers, before and after any change to request building, the
  recorder or the managed device writer): `evals/reconstruct.test.ts`, `evals/run-replay.test.ts`,
  `evals/recorded-permission-context.test.ts`, `runtime/permission-context*.test.ts` (including the
  `.dual` file in the container project) and the cross-path smoke test `runtime/permission-activation.test.ts`
  (one app on the production gate: an anonymous IM guest, a local device on the real gateway and a device-fake cloud
  device each record a schema-valid v2 context before their first request, every request locates the latest
  one, a profile change appends one, an unchanged follow-up none).
  Full-run replay (`evals/recorded-permission-context.ts`, spec B4): earlier runs' contexts are seeds; the target
  run's are fed by the recorded-only feeder at the generated request boundary (sparse `(step, attempt)` table,
  monotone, idem `replay_permission_context:<generatedRunId>:<originalSeq>`), so generated requests carry the
  recorded content and their metadata locates the generated seq; none for a recording without markers.
  `replayLoopDeps` (`evals/worker.ts`) strips any live recorder, and the live recorder refuses an eval conversation
  or a tree whose root is one. The result reports `permission_profile_changed` and `device_sandbox_changed` from
  the original-coordinate diagnostics (`recordedRunPermissionDrift`; `RunReplayResult.permissionContextDrift` /
  `deviceSandboxDrift`). `RecordedToolPipeline` copies a managed `device_paths` whole and a matched result's `review`
  verbatim (absent stays absent); a replay never previews, reviews, admits, provisions, resumes, probes or touches
  a device.
- **Attachments** (attachments-on-demand spec `docs/superpowers/specs/2026-11-17-attachments-on-demand-design.md` §5.2):
  the log holds `image` / `document` / `file` blocks with a `ref` source, its name and its size; the request names the
  model's content and the attachment's `MediaInfo` (size, PDF pages, etag, the unsigned `uri`) supplies the rest.
  A `file` attachment, and a text attachment above `TEXT_INLINE_MAX_CHARS` (8 000), render as one reference line
  (`attachmentReferenceText`, with the object URI and `FetchAttachment`) — never bytes, never a truncated inline,
  recorded as outcome `reference`. No new model-visible input is logged, so no `DriftReason`. Case in
  `reconstruct.test.ts` ("a text attachment over the inline cap …").
- **Referenced project files** (composer menus spec `docs/superpowers/specs/2026-11-28-composer-menus-design.md`
  §5): checked with `stat` at send time and logged in the `user_message` as one English text block per file
  (`projectFileText`: the relative path and the project root), after the `@` resources' bodies and before the
  uploaded files' blocks, with `payload.projectFiles` (block i at `content[1 + attachments.length + i]`). Nothing is
  read at build time or in a replay, so no `DriftReason`. The command review reads these lines as the person's
  intent, never the `@` resources' bodies. Case in `reconstruct.test.ts` ("referenced project files …").
- **Referenced conversations** (@ conversations spec `docs/superpowers/specs/2026-11-28-at-conversation-design.md`
  §2): the sender's own conversations named in `conversationRefs` are read at send time (the latest
  `compaction_summary` and the user / agent text after it, or the last messages; fixed bounds in
  `conversations/conversation-ref.ts`) and logged in the `user_message` as one English quoted block each
  (`conversationRefText`: title, id, agent, last active date, a running note, a closing line pointing to the
  Platform tool's `conversations.events`), after the project file lines and before the uploaded files' blocks,
  with `payload.conversationRefs` (block i at `content[1 + attachments.length + projectFiles.length + i]`).
  Request building and replays never read another conversation, so no `DriftReason`. The command review skips
  these blocks (quoted material, not the person's intent). Case in `reconstruct.test.ts` ("referenced
  conversations …").
- **Inline tokens** (composer inline tokens spec `docs/superpowers/specs/2026-11-28-composer-inline-tokens-design.md`
  §3.5, §3.6): each U+FFFC marker of the body is logged in `content[0]` (or `skill.arguments`) as its English
  placeholder (`[connector: …]`, `[resource: … from …]`, `[file: …]`, `[project file: …]`, `[conversation: …]`),
  and each file block follows its `[file: <label>]` line (file tokens first, then uploads, labels numbered per
  kind). Placeholders and file lines are logged content, rebuilt as they are; `payload.inline` (offsets, labels,
  refs) is display only: request building never reads it. No `DriftReason`. Case in `reconstruct.test.ts`
  ("inline tokens …").
- **Connector mentions** (same spec §3.5): a connector token logs a mention block (after the referenced
  conversations' blocks) and `payload.connectorMentions[]` `{ connectorId, slug, name, toolCount, loadedTools }`.
  `loadedTools` holds the connector's offered keys whenever it offers at most 20 tools (empty above that),
  whatever the send-time tool search state; `loadedToolKeys` adds them to the loaded set beside
  `tool_result.loadedTools`, in seq order, so a step with tool search sends their full definitions from this
  message on (later turns too), and a step without tool search ignores them (every tool is loaded anyway). The
  mention block's last sentence is the send-time tool search snapshot. From the log alone: no `DriftReason`.
  Case in `reconstruct.test.ts` ("connector mention loads tools …").
- **A reply cut off at the output token limit** (issue #951): an `assistant_message` with `stopReason:
  "max_tokens"` is followed in the request by the `role: "system"` `OUTPUT_TRUNCATED_TEXT`
  (`runtime/context/output-truncated.ts`), derived from the logged stop reason alone, so no event
  and no `DriftReason`. The loop gives the model another step (no tools node: providers drop a
  cut-off tool call), up to `MAX_TRUNCATED_STEPS` in a row, then the run ends with `max_output`.
  Case in `reconstruct.test.ts` ("replies cut off at the output limit"). A model-fake reply longer
  than four characters per output token is cut off, so tests that need long replies stay under it.
- **Run outcome notes** (reliability spec "Run outcome notes", maintainer decision 2026-11-28): every
  `run_failed` / `run_aborted` of a run that is not a compact run renders as one `role: "system"` note at
  its position, "The previous run ended before it finished: <reason>." (`runtime/context/run-outcome.ts`;
  the reason is a neutral category of the abort reason or error code, never the recorded message). A
  summary that covers it drops it; the compaction transcript carries it as a `System reminder:` line.
  From the log alone, but new model-visible input over logs that already exist, so
  `model_call.request.runOutcomeSeqs` records the terminal events a request rendered (absent when none)
  and reconstruction reports `run_outcome_note` (after `context_fit`) when the rebuild renders another
  set: a request sent before the notes existed, never a candidate. Cases in `reconstruct.test.ts` ("run
  outcome notes" and the drift group). The summary's framing also opens with "The earlier part of this
  conversation was compacted into the summary above and is no longer shown verbatim." (compaction spec
  §4.2.2): a framing text, rendered for every log, no `DriftReason`. `compaction_skipped` (a manual
  compaction with nothing to summarize, spec §4.7) is display only, never model-visible.
  `compaction_summary.model` / `compaction_failed.model` (the ref of the model that wrote or failed, compaction
  model spec §7.1) are not model-visible; a compaction-model summary is `method: "transcript"`.
- **Idle compact runs** (idle compaction spec §5): `run_started.compactOrigin` (`idle`; absent = manual) and
  `run_aborted.reason: "superseded"` (an idle compact run preempted by input, no account) are display and
  run-control fields, never model-visible, so no `DriftReason`. Request building skips them (a compact run's
  terminal events render no outcome note) and eval planning skips idle compact runs like manual ones; the
  summary an idle run writes is an ordinary `compaction_summary`.
- **A watched wait** (browser long waits spec §5.4): what the model reads is the resumed handler's `tool_result`, or
  `WAIT_SKIPPED_TEXT` for one skipped by a message (a logged `tool_result`); `question_asked.watch` and
  `question_answered` outcome `woken` are not model-visible. No `DriftReason`; full-run replay returns the recorded
  result and never creates questions or polls (`reconstruct.test.ts` "watched waits").
- **A question skipped by a message** (reply-while-question spec §12): the skipped result is a logged `tool_result`,
  the message a logged `user_message` taken in at the recorded `absorbedUpToSeq`; `question_answered` (outcome
  `skipped`, `skippedBySeq`) is not model-visible. No `DriftReason`; full-run replay returns the recorded skipped
  result and never creates questions. Cases in `reconstruct.test.ts`: a skip, and a message logged while the asking
  step streamed (model-fake `slowtool:<ms>:<name>:<json>`).
- **`run_context`** (run context spec `docs/superpowers/specs/2026-11-08-run-context-design.md`): written at run start by
  `RunContextService.record` (after `skills_catalog`, under the conversation row lock, idem `run_context:<runId>`): the
  agent version's name and description, the org, the date (clock seam `RUN_CONTEXT_CLOCK`), the zone and language of the
  person whose message started the run (`user_message.timeZone` / `locale`, not model-visible); a sub-agent's roster
  name and `dispatchedBy`. First one full, later ones only changes (a date only forward unless the zone changes).
  Rendered at its position as a system message (`runtime/context/run-context.ts`); covered by a summary, the fold at
  the boundary follows the summary whole; left out of the compaction transcript. `user_message.sender` (display name
  and role at send time) renders as a separate first text block `From <name> (<role>)` only when the sender changes,
  and again on the first message after a summary (`senderLines`, log only). Also `attribution` (spec
  `2026-11-14-agent-attribution`): the effective attribution line of agent-created commits and pull requests
  (platform defaults or the agent's override, with the resolved conversation link), fixed at the run start that
  wrote the event; the instruction is rendered from it, a later change renders the new values, and turning it off
  renders the explicit off line. Both are in the log: no `DriftReason`; old logs (no event, no field) rebuild byte
  for byte. Full-run replay copies the run's `run_context` as recorded.
- **Tool-result images** (vision-read spec §1.4, tool result images spec `2026-11-25-tool-result-images-design.md`; `runtime/context/build.ts`): a `tool_result.media` entry `{ attachmentId, name, mediaType, size }` is a `read` copy the builtin Read stored, or one the pipeline stored from an image block of any tool's result (`tools/result-images.ts`; a tool never names an id). It is rendered after all the tool results of that message, as `Image from <toolKey> (file_id <id>):` plus the image; a model without vision gets `[Not shown to you: this model cannot view images.]` after `Read`, and after any other tool the same text plus `If Read is available to you, Read with file_id <id> sends it to the organization's vision model, if one is set.` A vision model keeps only a window of these images (`readImageWindow`: when more than `attachments.readImagesPerRequest` are kept, cut to the newest half, so the prefix stays stable between evictions); the dropped ones render `[Image from <toolKey> (file_id <id>) not included in this request.]`, outcome `not_included`. The configured window is recorded as `model_call.request.readImagesPerRequest` (only when such an image is rendered), so a replay repeats the evictions and request building reads no config. The image's line in `tool_result.content` (`[Image (<type>, <size>, W×H), file_id <id>]`, or `… not stored, so not shown: <reason>`) is written once. `RecordedToolPipeline` copies a matched result's `media` whole and stores no new copy. No new `DriftReason`.
- **Device merge notes** (#1556 e1, `formatExec` / `mergeNotes` in `tools/builtins/sandbox/bash.ts`): a `Bash` result on a device that merges a command's writes from an overlay ends with lines for the paths not kept on the computer, the ones not merged (changed there meanwhile) and a merge that failed closed. They are part of `tool_result.content`, written once, so a replay renders them as recorded: no `DriftReason`. Paths and the merge error are quoted as JSON strings (a `]` in one cannot fake a note); a rest over 100000 reads "more than 100000". A background command's report is logged with its finish (`background_task_finished.merge`, from the exited status or the already-exited or stopped stop); `renderBackgroundFinished` appends the same notes from the payload (not when `reported`: the `TaskOutput` / `TaskStop` result that reported it shows them, read from that event; after an unreported finish those tools put them under a "recorded when the task finished" line). From the log alone: no `DriftReason`; an old finish without the field renders byte for byte.
- **`plugin_context`** (memory spec §6.1, `runtime/context/plugin-context.ts`): a `context@1` provider's text `{ plugin, text, hash }`, rendered at its position as `<plugin-context plugin="…">` (empty text: nothing), the latest non-empty one per plugin again after a summary (name order, after `device_paths`), left out of the compaction transcript; in the log, so no `DriftReason`; full-run replay copies the run's events as recorded.
- **`project_root`** (project root spec §4.4–§5, `runtime/context/project-root.ts`): a bound conversation's project as its run start read it (`AGENTS.md`, skills by name / description / digest, or `unavailable`), rendered at its position as a system message (`projectRootText`: after the agent's own instructions, skills as `project:<name>`, a name over `Skill`'s 64 characters left out with a warning at the run's first step; unavailable: one line), the latest one again after a summary (after `plugin_context`), left out of the compaction transcript; a logged project with skills offers `Skill` (`hasProjectSkills`). In the log, so no `DriftReason`; `Skill`'s project body is an ordinary tool result; full-run replay copies the run's event as recorded and never reads a device.
- **Conversation source in a replay** (memory spec §6.2): a case records the original conversation's `source`; a full-run replay seeds its eval conversation with it and lists that source's tools (a `channel_group` case never offers a `sources: ["web", ...]` tool). A case taken before the field existed replays as `web` (a child case as `subagent`).
- **Automation messages** (scheduled tasks spec §6, §12; the log keeps the frozen names `schedule`, `ScheduleMarker`): an automation's `user_message` carries `schedule { taskId,
  taskRunId, scheduledFor, trial, taskName, localTime }`, fixed at write time; request building renders only the
  header `[Scheduled task "<name>", run for <local time>]` (`scheduleHeader`, a text block after the sender line; the wording "Scheduled task" is model-visible and
  stays after the rename),
  never the task row, so a rename changes no rebuilt request. Its zone is the message's `timeZone` (the
  `timeZoneOverride` of `readMessageContext`), so `run_context` follows. `run_started.trigger: "schedule"` is
  display only. In the log: no `DriftReason`.
