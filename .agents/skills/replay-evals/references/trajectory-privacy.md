# replay-evals: Trajectory Viewer, Usage Events, and Privacy

Part of [SKILL.md](../SKILL.md).

## Trajectory viewer and privacy

- After `trajectories.read` (member and up), the service additionally checks "org admin or the agent's owner" (the owner is read live); eval replay conversations
  (`kind = 'eval'`) are visible only to org admins (Ruling S1-c). **No permission and does not exist both return 404** (`trajectory.not_found`).
- Every view of trajectory details or eval case details writes the audit entry `trajectory.viewed`. Eval data has no export endpoint. Super admins cannot read conversations by default.
- Latency is derived from event `created_at`, with no new event fields (C2): model latency = that step's `usage` - `model_call`, tool duration = `tool_result` -
  `tool_call_started`, approval wait = `approval_decided` - `approval_requested`. Cost comes from the snapshot captured on each `usage` write. Aggregate by recorded currency and flag missing prices. Snapshot prices are reporting metadata, independent of model request reconstruction.
- A compaction call logs its own `usage` event with `purpose: "compaction"` (written with
  `compaction_summary` / `compaction_failed`, before the step's `model_call`). It is not a step call:
  anything that pairs `usage` with a step's `model_call` (estimate calibration, trajectory steps,
  step-replay baselines, `plan_step`) must skip it; run totals (trajectory `totals`, `plan_run`,
  full-run replay summaries) include it, since it is real spend. It is not model-visible and needs no
  `DriftReason`. A summary call cut off at `max_tokens` is asked once more (context compaction spec
  §4.2.1): the retry logs its own compaction `usage` (key suffix `:retry`, same `chunk`); the summary
  request itself is never replayed (requests rebuild from the logged `compaction_summary` text), so
  its retry note needs no `DriftReason`.
- The in-context summary (idle compaction spec §9.4, `runtime/context/in-context-compaction.ts`):
  an automatic compaction first tries a side request that is the conversation's last request rebuilt
  through the zero-drift path (`liveSnapshot` + `reconstructInputs` / `assembleModelRequest`),
  extended with what the next step would add, plus the summary instruction (`toolChoice: "none"`,
  the recorded `cacheTtl`, purpose `compaction`), so the vendor serves the prefix from its cache. It
  runs only for a model in the quality-gate table (`IN_CONTEXT_SUMMARY_MODELS`), the same model as
  the last call, and never for a manual compact run (`manual`, ruling R13: the #990 transcript
  plan), on the reactive path (`transcriptOnly`) or in replays (no `liveSnapshot`); any skip summarizes the transcript (a `debug` line, `context=Compaction`). With
  boundary mode `all` it covers every event the request includes. `compaction_summary.method`
  (`in_context` / `transcript`, absent = transcript) records the path; it is not model-visible
  except through the summary's framing sentence (`summaryText`), derived from the log, so it needs
  no `DriftReason`, and the side request itself is never replayed.
- A conversation title call (UI refresh B, `conversations/titles.ts`, queue `cap-kernel-titles`,
  model purpose `title`) logs its own `usage` event with `purpose: "title"`, `step` 0 and no run
  (`runId` null). It is not model-visible to the agent (request building skips `usage`), needs no
  `DriftReason`, and replays never run it (eval conversations have `kind = 'eval'`; seed events
  copy it as data only). Step consumers skip every `usage` with a `purpose`; it belongs to no run,
  so run totals never see it; `usage.report` delivers it with `purpose: "title"` and `runId: ""`.
  Titles are generated after a completed run; a rename always wins (the generated title is written only while
  `title_source IS NULL`), and titles reject control, bidi and other format characters (ZWJ / ZWNJ allowed; `packages/kernel/src/text.ts`).
