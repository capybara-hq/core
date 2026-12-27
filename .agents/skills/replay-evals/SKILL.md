---
name: replay-evals
description: 'Use when changing request building (runtime/context/build.ts, model-call.ts, model-visible event log), the trajectory viewer, or evals (step/full-run replay, case snapshots, judge): replay zero-drift invariants, DriftReason, tool map, skill invocations, sub-agents, RecordedToolPipeline, cap-kernel-evals, privacy, and hooks in replays.'
---

# Evals and replay

Code is in `packages/kernel/src/evals/`; HTTP is under `/api/v1/orgs/:orgId/trajectories*` (`trajectories.read`), `/eval-sets*`,
`/eval-runs*` and `/eval-results/:id/label` (`evals.manage`). Web: the trajectory viewer `/trajectories` and evals `/evals` (`TracePage`,
see `.agents/skills/writing-web-ui`). Design basis: overall design §6 principle 8, M6 plan C1-C9 (D2-D6).

## Core invariant (read first)

**The event log is the single source of truth**: any model request can be reconstructed from the log plus the agent version, with zero drift on logs written by the current format (no frozen compatibility copies before 0.1.0). Every new model-visible input must be logged (never read live from PG/config/clock during request building) and paired with a `DriftReason` when it can differ at reconstruction.

Before and after changing `runtime/context/build.ts`, `runtime/model-call.ts`, or anything model-visible in the event log, read [references/replay-invariants.md](references/replay-invariants.md) and run:

```bash
pnpm exec vitest run packages/kernel/test/evals/reconstruct.test.ts
```

## References

| Reference | Read when working on |
|---|---|
| [references/replay-invariants.md](references/replay-invariants.md) | Zero-drift reconstruction (`reconstructRequest` / `assembleModelRequest`), `DriftReason` and `DRIFT_ORDER`, command recovery & review records, permission/sandbox context, compaction, media placeholders, run outcome notes, and all model-visible log invariants |
| [references/runtime-events-and-switches.md](references/runtime-events-and-switches.md) | Queued mid-run messages, model and effort switches, skills catalog snapshots, and the Claude Code tool map |
| [references/subagents-and-skills.md](references/subagents-and-skills.md) | Sub-agents (inline and background, child cases, `subagent_changed`) and manual/forked skill invocations (`skill_fork_result`) |
| [references/trajectory-privacy.md](references/trajectory-privacy.md) | Trajectory viewer access control (404, `trajectory.viewed` audit, no export), latency/cost derivation, compaction/in-context summary usage, and conversation title usage |

## Case snapshots and eval sets

- An eval set belongs to one agent (C4). An org admin adds cases from real conversations (by run) or by sampling; the run must have reached a terminal state (`eval.run_not_finished`).
- A snapshot (`evals/snapshot.ts`, stored in `eval_cases.snapshot`) = the events up to that run's terminal state + the referenced agent version definition + the tool definitions the requests used
  (by specHash); the serialized size must be <= `evals.maxCaseBytes` (`eval.case_too_large`), and each set <= `evals.maxCasesPerSet`.
  Media bytes are not copied: replay fetches the original attachment by reference, and deleted ones get a "no longer available" placeholder (`media_missing`).
- When a case is written, the replay plan is computed from the snapshot (`evals/plan.ts`, stored in `plan_step` / `plan_run`); estimation and start read only the plan columns, not the snapshot.
- Always read snapshots through `readSnapshot`: it normalizes the pre-rename `{kind:"app", appId}` to the connector form (C27).
- Deleting an eval set: cases are hard-deleted (results cascade), the set row stays as a soft-deleted stub (Ruling S1-a), runs in progress are cancelled, and the eval conversations are deleted.

## The two kinds of replay

- **Step replay** (`step-replay.ts`, C5): keeps the recorded tool definitions and swaps only the system prompt (instructions), model and params; one result per replayable model call.
  A candidate = an optional agent version + optional model / params (`modelParams`, validated against the candidate model's declarations, `eval.candidate_invalid`) / instruction override.
- **Full-run replay** (`run-replay.ts`, C6): runs the **same** `LangGraphLoop` in a hidden conversation with `kind = 'eval'`, with the tool pipeline replaced by
  `RecordedToolPipeline` (`recorded-tools.ts`):
  - **Never executes any tool**: no policy, approval, sandbox or connector, and no handler is called; it matches the first unused recording exactly on (toolKey, normalized arguments),
    and if nothing matches it returns the English error result `REPLAY_NO_RECORDING` (`isError: true`) and records `tool_unmatched`.
  - Normalized arguments leave out display-only arguments (`MATCH_IGNORED_FIELDS` in `recorded-tools.ts`: `Bash` `description`),
    so recordings made before the argument existed match calls that pass it, and the reverse; the structural diff (`diff.ts`) compares
    calls the same way (`matchKey`).
  - The candidate sees the **current** tool definitions (builtins are deployment-wide, not per agent version), so a builtin schema change (e.g. `Bash` gaining `description`) is not drift and records no `tools_changed`; step replay instead pins the recorded definitions (C5). `RecordedToolPipeline` does not validate input either, so a replayed call missing a now-required argument still gets the recorded result.
  - Seed events keep their original seq; mid-run messages absorbed during the original run are fed in at the original absorption step; after a crash, that case's old eval conversation is deleted and the case reruns from the start.
  - Finished background tasks (`background_task_finished`, background Bash spec §2.4, §4.4) are absorbable like messages (`isAbsorbable`, the loop's `pendingAbsorbable`): `build.ts` places them by the same `absorbedUpToSeq` rule and renders them as a system message (`renderBackgroundFinished`, one short line when `reported`), a full-run replay feeds recorded ones at the step that absorbed them (no task starts, polls or stops), and a wake run (`run_started.trigger: "background_task"`) is seeded from its recorded boundary (`run_started.triggerSeq`; older recordings: the newest finish after the consumed position that is neither `reported` nor a person's stop), not the last message. New input, so no `DriftReason`. A recorded background `Bash`, `TaskOutput` or `TaskStop` result replays as recorded (`run_in_background` stays in the match key), and `TaskOutput` / `TaskStop` come with `Bash` in every request, so a recording of a `Bash` agent made before them shows the expected `tools_changed`.
  - Eval conversations always return 404 on the ordinary conversation endpoints; there is no real-tool replay (D2).
- Scoring (`diff.ts`, `judge.ts`): structural diff (tool calls / arguments, text LCS similarity, C8) + an optional LLM judge + manual pass / fail in the viewer.
  The judge uses the model purpose `eval` (`model_purpose_mappings`, deployment default, overridable per org; judge enabled but not mapped -> `model.unconfigured`),
  with an output cap of `evals.judgeMaxOutputTokens`; the content being compared is placed in the user message as data only.

## Eval queue, concurrency and token caps

- Queue `cap-kernel-evals`, one job per case, `eval-<runId>-<caseId>` (queue names and job ids contain no `:`), consumed only on the `worker` role,
  `evals.workerConcurrency` jobs per replica. The per-org concurrency quota is the Redis ZSET `capk:org-evals:<orgId>`, capped by `evals.orgConcurrency`
  (default 2, hot-reloadable); a job that can't get quota is delayed by 5 seconds.
- The pre-run estimate (`POST .../runs/estimate`, D5) gives the expected request count, tokens, and the default / max / effective cap; `tokenCap` defaults to
  `evals.defaultTokenCap` and must not exceed `evals.maxTokenCap` (`eval.token_cap_invalid`).
- Accounting (`budget.ts`): usage = input + output + cache read + cache write; `consumeTokens` accumulates atomically in PG `eval_runs.tokens_used`,
  and the run is set to `capped` once the total reaches the cap, after which no new requests are sent; in-flight requests may exceed it (at most one extra per concurrent job). **Attempts that fail after being sent are
  likewise counted by estimate**, and requests already sent by an old execution that lost its claim are counted too (Ruling P2); judge requests count as well.
- Before every model request, check that the run is still active (not cancelled / not capped / org and agent not deleted) and still holds the claim; results are written by claim number. After
  `evals.maxConsecutiveErrors` consecutive error results the run is `failed`. A set whose agent was deleted can no longer be estimated or started (`agent.not_found`).
- When a provider extension is revoked / upgraded / reloaded mid-request (`ExtensionUnloadedError`, for example after changing a non-hot deployment config): handled like the runtime, as a retryable
  `run.provider_unavailable`; step replay and judge requests both retry (failed attempts are still counted by estimate), and the retry picks up the new instance live; no error is recorded and the circuit breaker is untouched. Run states: `queued` / `running` / `completed` / `cancelled` /
  `capped` / `failed`; result states: `pending` / `running` / `done` / `error` / `skipped`.

## Hooks and replays

- `hook_denied` events are **not model-visible**: `runtime/context/build.ts` skips them. A
  `tool.preExecute` denial reaches the model as the denied call's `tool_result` text, which is already
  in the log, so it needs **no `DriftReason`**. A model-path denial ends the step with a `RunError`
  and puts nothing in a request.
- The provider boundary runs `model.request` in policy-only mode with `purpose: "eval"` for judge,
  single-step and full-run replay requests, including replay compactions. The payload carries the
  case organization and the model request with media placeholders. A denial blocks the provider
  call and writes `hook.denied` with `detail.purpose: "eval"`. Single-step and judge denials write
  the audit in the same transaction as the claimed eval result. Full-run replay logs the denial
  with its conversation events and uses recorded tool results.
- Full-run replay still enqueues usage to `usage.report` with `conversationKind: "eval"`;
  single-step replays and judge calls are not reported.
- The trajectory shows denials: `toolCalls[].hookDenied` and `steps[].modelHookDenied`.

## Web tools and replays

- `WebFetch`'s extraction logs a `usage` event with `purpose: "web_fetch"` and the call's `callId`. It is **not model-visible** (`build.ts` skips usage events), so it needs **no `DriftReason`**. Trajectory building counts it in the totals and keeps it out of step pairing, like a compaction or title call's usage (`evals/trajectory.ts`).
- `WebSearch`'s date line is part of the recorded `tool_result`, so a replay shows the date of the original call. Full-run replay uses recorded results only: it never calls a web provider or the extraction model, so it fires no extraction hooks.

## Tests

- Unit / HTTP: `packages/kernel/test/evals/` (`reconstruct`, `step-replay`, `run-replay`, `runs`, `judge`, `diff`, `sets.*`,
  `trajectory.*`), `packages/kernel/test/runtime/tool-map-render.test.ts` (map texts) and
  `packages/kernel/test/catalog/claude-superpowers.e2e.test.ts`. To compare reconstructed requests with real ones, install
  `captureProviderRequests()` (`test/helpers/provider-capture.ts`) before the kernel starts. For a deterministic judge verdict,
  map the `eval` purpose to a fake model extension in the test (such as `judge-gate` in `m6-segment1.dual.test.ts`).
- Dual-replica: `runs.dual.test.ts` (org concurrency 1 / 2, `capped` after the limit and the bound on overshoot), `m6-segment1.dual.test.ts` (conversation -> trajectory ->
  eval set -> killing a replica mid step replay -> full-run over the limit -> labeling).
- Always run vitest from the repo root (`pnpm exec vitest run <path>`): the root config carries the `@capybara-hq/source` condition that dual-replica tests need to load extensions from source.
