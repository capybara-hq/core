# replay-evals: Sub-Agents and Skill Invocations

Part of [SKILL.md](../SKILL.md).

## Sub-agents (phase C, sub-agents spec §15; background sub-agents, agent map spec §8)

- **Parent requests** change through the `Agent` / `SendMessage` tool definitions (by spec hash), their `tool_result` texts and the
  model-visible `subagent_delivery` events (a child's report, note or finish, rendered like an interjection by
  `renderSubagentDelivery`); the other `subagent_*` events (`subagent_dispatched`, `subagent_finished`, `subagent_waiting`, …) are not
  model-visible and request building skips them.
- **`subagent_delivery` is the third absorbable event** (with `user_message` and `background_task_finished`, `isAbsorbable`): `build.ts`
  places it by `absorbedUpToSeq`, a full-run replay feeds a recorded one at the step that absorbed it, and a wake run
  (`run_started.trigger: "subagent"`) is seeded from its recorded boundary `run_started.triggerSeq` (the delivery), not the last
  message. New input, so no `DriftReason`. Pinned by `run-replay.test.ts` ("a wake run with trigger "subagent" …", "a delivery
  absorbed mid-run …") and `reconstruct.test.ts` ("a parent request with a subagent_delivery …").
- **A run that handed back and completed writes no finished delivery** (acceptance 2026-11-07, only `subagent_finished`); older
  logs keep their `handedBack` delivery and its "already delivered" line. The switch is the delivery's absence in the log, so no
  `DriftReason`: `reconstruct.test.ts` "a handed-back finish: an old log's delivery keeps its line …".
- **Parent full-run replay** needs nothing special: `RecordedToolPipeline` matches each `Agent`, `SendMessage` and `SubagentHandback`
  call by `(toolKey, canonical input)` and returns the recorded result; it **never dispatches, sends, hands back or wakes**: no child
  conversation or run, no `subagent_*` event, no `subagent_dispatches` row, nothing appended to another conversation, no child tokens.
  Parallel calls replay in the same step; a `SendMessage` matches because the recorded `Agent` result gave the model the same
  `agentId`. Pinned by `test/evals/subagents-replay.test.ts` and `run-replay.test.ts` ("replay never dispatches, sends or hands back").
- **A child is an ordinary case** (`addCase` accepts `kind = 'subagent'`; sampling stays `chat` only), listed under its conversation's
  agent: the parent's for `general` / inline / plugin templates, the dispatched org agent's (its `runs.agent_version`) for an org agent.
  `takeSnapshot` copies `subagent: { definition, preamble }` from `subagent_started` and `parent` (the dispatching call, from
  `subagent_dispatches`; navigation only, shown on the case detail). `caseBase` uses the logged definition (model included), never
  `definitions`; a child step therefore never gets `definition_missing`. For a follow-up's run the
  snapshot's definition carries that run's narrowing (`user_message.dispatch.narrowed` on its task message: the union of the frozen
  and the current version's `disabledTools` / `disabledSkills` at the restart by `SendMessage`), as the run itself used. A child case offers the sub-agent message tools as its recorded requests did (a fork invocation's child has none).
- **Child requests** render the logged preamble and instructions (`build.ts` reads `subagent_started`), also under a candidate.
  `subagent_changed` (`reconstruct.ts` `subagentChanged`, pure): a candidate whose effective definition differs from the logged
  one in instructions, turned-off skills (canonical `disabledSkills`) or tools: the same version with an instruction override;
  another version of the case's agent (an org agent's next version; for templates the parent's version: `general` takes its
  instructions and tools, `inline` its template of that name, gone = changed); a plugin template's current version
  (`ReconstructOptions.subagentTemplate`, read by the worker; removed = version 0). Model and params are separate candidate axes.
  Template narrowing that needs the database is not recomputed; instead, from the snapshot alone, an `inline` child compares its
  whole template between the case's version and the candidate's, and a `general` / `plugin` child also compares the parent's
  turned-off tools, canonical `disabledSkills` and roster entry (`subagents.general`, the selected template), and an `inline`
  child the parent's side as well; any difference counts. Not compared: the candidate's `subagents` block as the child's own
  roster, and whether it offers `Agent` (that follows the child's depth: `keepAgent` comes only from the logged child); a nesting
  child's dispatches are its recorded `Agent` results.
- **Candidates on a child case** (`resolveCandidate` with the sub-agent's source): the request always renders the logged definition
  (preamble and instructions from `subagent_started`); only the candidate's **model and params** change it. A candidate's
  **instructions are not applied** to a child's request: they only flag `subagent_changed` (so an instructions-only eval run over
  child cases sends baseline-identical requests). The model is the candidate's, else the other version's only for an org agent child,
  else the logged one (a template tier never follows the parent's model). Params: the candidate's, else (an org agent child under
  another version with that version's model) that version's `modelParams`, else the logged ones when the model is unchanged. An
  instructions override flags every child (`subagent_changed`), so under another version it reports it for every source too. Another version's own definition is passed separately
  (`ResolvedCandidate.subagentVersion` / `ReconstructOptions.subagentVersion`) and used only for the `subagent_changed` comparison. The
  run plan prices such cases the same way (it reads the sub-agent source from the snapshot only for a version-only candidate).
- A plugin template child's case is compared with the template's **current** version (`currentTemplate`, the one DB read): once the
  plugin was upgraded after the case, any changed candidate (a model-only one too) reports `subagent_changed`, and an upgrade landing
  mid-run can give two cases of one run different answers.
  The comparison also covers the content source (`subagent_started.template.platformTemplateId`, not model-visible; absent = the org's
  own template): an org copy linked to a platform template, or a pin changing back, reports `subagent_changed` once even when the
  version number happens to match.
- **Child full-run replay** runs the logged definition with the candidate's model and params only, and the logged `maxSteps`; the
  run result's drift gets `subagent_changed` by the same rule (`subagentCaseChanged`).
- **Trajectory**: an `Agent` call (or a `SendMessage` that restarted a child) carries `subagent: { subagentId, childRunId, agentType, resumed, status }` (`running` until its
  `subagent_finished`); a child's detail carries `conversation.parent` (the first dispatching call). A child's access is its parent's
  (the parent conversation's agent owner or an org admin; the dispatched org agent's owner gets 404, and a non-admin viewer of an
  org agent child must also still see that agent, as on the conversation read path), so a link never exposes a child the
  viewer cannot open.

## Skill invocations (phase D, manual skills spec §4.3, §6.3, §7)

- **`user_message.skill`** (`{ id, version, source, name, plugin?, arguments, mode, agentType? }`) records which skill version
  a person invoked with `/name args`. It is **not model-visible**: the rendered text (the `<skill_invocation>` block with its lead
  and optional lines, or the fork lead) is the message's `content`, written once at send time. Request building never re-renders
  it from the skill tables, so a later version, a deselected or a deleted skill never changes an old request.
- **`skill_fork_result`** (`{ invokedSeq, subagentId?, childRunId?, text }`) is **model-visible**: the report of the sub-agent a
  fork invocation ran (`Report from the sub-agent that ran the skill "{name}":` + phase C's result text, or the stop / not-started
  text), written once (idem `skill_fork_result:<seq>`) before the parent's first model call. `build.ts` appends it as a second
  text block of its invocation's user message (same user turn, wherever that message is placed); it is rendered at its own
  position instead when the invocation is covered by a summary, or when a `model_call` absorbed the invocation before the
  report was logged (that request already sent the turn: append-only). Compaction records render it as `User: …`. The
  fallback reports (nothing dispatched before the run ended, an unreadable SKILL.md, storage down at dispatch) are fixed
  English texts in `runtime/subagents/skill-fork.ts`, logged like any report.
- **The compaction line** (`Skills invoked earlier in this conversation: {names}. Call Skill …`) follows the restored
  catalog after a summary whose range holds inline invocations: a person's and the template skills the kernel wrote as
  invocations at a child's start (`skill.template`), so the line names no invoker. It is computed from the log only
  (`invokedSkillNames`, the `skill` fields of covered messages), so replay renders it identically; logs without invocations
  render as before.
- **Template skills at child start** (`runtime/subagents/template-skills.ts`): a template child's `skills` are written at
  dispatch as inline invocation messages after the task (the version's `skill` record and rendered text), no longer as a
  preamble line. In the log, so no `DriftReason`: older children's logged preambles with the line still rebuild byte for
  byte, and a candidate that changes a template's skills is flagged by `subagent_changed` as before. A child case is titled by
  its task, never by these messages (`caseTitle`). Pinned by `subagents-replay.test.ts` ("an inline child starts with its
  template's skills …").
- **No new `DriftReason`**: the invocation text and the fork report are inputs fixed in the log, like the `@` resource bodies read
  with the person's credentials at send time. A baseline reconstructs them byte for byte, and a candidate agent version that no
  longer selects the invoked skill still replays the recorded message (a person's input is not the agent's to change).
  `Skill` of an invoked manual-only skill is an ordinary logged tool result.
- **Full-run replay** of a run triggered by a fork invocation never dispatches (spec A5): `runReplay` gives the loop
  `recordedSkillForks` (`runtime/subagents/skill-fork.ts`) in place of the live `skillForks`, which appends the recorded
  `skill_fork_result` and writes no `subagent_*` event, `subagent_dispatches` row or child run. A recording without a report (the
  original run was stopped before it) ends the replayed run at that point with no model call (`completed`, not `aborted`: an aborted
  replay outcome reads as a lost claim to the eval worker). Every terminal path writes a report, so a recording without one
  only arises in a crash window before the sweep; an original stopped mid-fork has a stop-text report, so its replay goes on
  to a model call the original never made (as a recorded stopped `Agent` call replays).
- **The fork child** is an ordinary phase C child case. `takeSnapshot` copies `subagent_started.template.invokedSkill` into
  `CaseSnapshot.subagent.invokedSkill` (`{ id, version, name }`), shown on the case detail (`EvalCaseDetail.invokedSkill`); its
  `parent.callId` is `skill-<seq>`. Never rendered.
- **Trajectory**: a fork invocation's run carries `skillFork: { invokedSeq, skill: { name, plugin?, arguments }, subagent?:
  { subagentId, childRunId, agentType, status }, report }` (the dispatch is at step 0 with no tool call, so it is not in `steps`).
- Coverage: `reconstruct.test.ts` (the "phase D" cases: inline invocations with a compaction, a manual-only skill's `Skill`,
  a fork with its report, and all of them together with a candidate that deselects the skills), `run-replay.test.ts` (recorded
  report, no report), `subagents-replay.test.ts` ("forked skills (phase D)": full-run replay of the parent, the child case with
  `invokedSkill`, the trajectory span) and `trajectory.test.ts`.
