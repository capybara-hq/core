# replay-evals: Queued Messages, Model/Effort Switches, Skills Snapshots, and Tool Map

Part of [SKILL.md](../SKILL.md).

## Queued messages (UI refresh B)

- There is no message queue for new input: a message sent during a run is logged at once as an
  ordinary `user_message` and absorbed by the run's next step (or starts the next run).
  `capybara.conversation_queue` only holds leftover rows
  queued by older versions, not in the log (the model has not seen them); each enters the log only
  when sent, as an ordinary `user_message` (author, text, the `@` resource blocks read at queue time,
  file refs), written by `RunQueue.ensureRun` (the dispatcher drains them one per run after each run,
  when the conversation is idle and the queue not paused; a paused leftover queue drains only after
  继续发送, `…/resume`) or by "send now". Their routes (`GET` / `PATCH` / `DELETE` / `…/send` /
  `…/resume`) stay until the contract step drops the table. Replay therefore needs nothing: the log
  holds exactly what the model saw, and an edit to a leftover's text never touches it.

- Run input and live drafts (run input spec 2026-11-07): nothing new is queued (`POST …/queue` is
  gone; send with `…/messages`). A message sent during a run is an ordinary logged `user_message` that a
  `model_call` absorbs (`absorbedUpToSeq`), so replay needs nothing. Live drafts (partial text and
  thinking of the step in progress, Redis keys `capk:run-draft:*` plus the bus) are display only:
  never in the log, never in a replay, no `DriftReason`; a resumed step resets its draft (`step_reset`).

## Model and effort switches (UI refresh B)

- A person switches model or effort with a message (`POST …/messages` or the first message of
  `POST /conversations`, fields `model` / `effort`): the kernel appends `model_switched { model, effort,
  byAccountId, reason: "user" }` just before that `user_message` (same transaction) and caches the
  result in `conversations.selection`. `model: null` = the agent's model, `effort: null` = the agent's
  saved effort or the model's default.
- The run worker reads the selection under the conversation row lock while it appends `run_started`
  (`readSelection`), so the selection in effect for a run is exactly `selectionAt(events,
  run_started.seq)` (`conversations/selection.ts`); the run uses `effectiveDefinition(definition,
  selection)` (model replaced; `modelParams` = the agent's own only while the model is the agent's,
  plus the effort; fallback untouched). A run already in progress keeps its model.
- A switched-to model that no longer resolves: the run appends `model_switched { model: null,
  effort: null, byAccountId: null, reason: "unavailable" }` (its own `runId`, before `run_started`)
  and runs on the agent's model.
- `model_switched` is not model-visible (request building skips it); its effect is in each
  `model_call` (provider, model, `params`), so baselines need nothing new and old logs (no switches)
  reconstruct byte for byte.
- Replays honor the switch: `caseBase` returns the run's definition with the switch applied (and the
  `selection`), so a step-replay candidate without a model override, and a full-run replay
  (`candidate.definition`), use the switched model; a candidate agent version gets the same switch.
  `model_switched` (DriftReason, after `params_changed`) flags a non-baseline reconstruction whose
  run used a switch and whose candidate model (`ReconstructOptions.modelRef`, or
  `ResolvedCandidate.overridesSwitch` for full-run results) replaces it. Covered by
  `reconstruct.test.ts` ("UI refresh B model switches" and the drift group), `step-replay.test.ts`,
  `run-replay.test.ts` and `runtime/model-switch.test.ts`.

## Skills snapshots and the tool map (phase B; pinning removed by skills default-on)

- **Skills are on by default** (`docs/superpowers/specs/2026-11-12-skills-default-on-design.md` §9): the catalog a run start resolves
  is the agent's own and shared skills plus every skill on in the org its `disabledSkills` leaves on. A skill that appears because a
  plugin was enabled gets a new snapshot and the existing "New skills" notice at the next run start: it is in the log, so no
  `DriftReason`. A step replay renders the recorded catalog whatever the candidate's `disabledSkills` say.
- **Catalog budget** (spec §7): the cut is decided when the snapshot is written (`skills[].nameOnly`, from
  `skills.catalogBudgetChars` at that run start), so rendering stays a pure function of the snapshot and needs no `DriftReason`; a
  later budget never changes an old request. A snapshot without `nameOnly` renders byte for byte as before. `sameSkills` compares
  `nameOnly`, so an entry crossing the budget writes a new snapshot and shows in the "Updated skills" notice at the next run
  start. Ranking: the agent's own and the org skills it shared, builtin, the org's own, then plugin skills.
  `skills.catalog_over_budget` (info) is logged at every run start while the catalog is over budget, whether or not a new snapshot
  is written. Zero-drift case: "a catalog budget change between runs" in `reconstruct.test.ts`; unit tests in
  `test/runtime/context/skills-budget.test.ts`.
- **Nothing is pinned**: run start reads no bodies, the `skills_catalog` schema has no `pinned` and request building renders no
  pinned skills (maintainer ruling 2026-11-16: a release-candidate snapshot's `pinned` is ignored; there is no `pinned_changed`).
- The `skills_catalog` event carries `skills` (each with `plugin`, the catalog item name, when the skill came from a plugin) and
  `toolMap` (the fixed English Claude Code tool-name map, present iff a skill has source format `claude-code`). Request building
  renders only these fields: the map after the catalog in the system segment; when a later snapshot changes the map, an append-only
  system notice; after compaction the current map is restored with the catalog. Code: `runtime/context/skills.ts`,
  `runtime/context/claude-tools.ts`, `skills/catalog.ts` (`SkillsCatalogService.record`).
- Platform skills (plugin scope phase 2): a snapshot entry's `source` is `platform:<object prefix>` for a platform skill version (read from
  `deployment/`, `skills/usable.ts` `skillFileStore`); an org copy linked to its platform skill keeps its id in agent definitions and
  snapshots and serves the platform's current version under that id, so linking or a platform update shows as one "Updated skills" notice
  (no removed / new entries, no definition rewrite). Old snapshots keep their org prefixes and still load.
- Promote on share (plugin scope phase 3, ruling P3-43): when an org skill is promoted to a platform skill, the owner's org row keeps its
  id and serves its own stored version while it equals the platform's, so the owner's agents see the same id, version and content: no
  "Updated skills" notice and no DriftReason. Other orgs' agents reference the platform id; an owner's later version reaches both as an
  ordinary update.
- A skill renamed under its id (the platform components migration renames an org skill whose name a platform skill on in the org has)
  is noticed as its old name removed and its new name added; no log before phase 2 holds such a change, so old logs render as before.
- The map is in the log, so a baseline can never miss it and it needs no drift reason of its own.
- **Changing the map text** (phase C changed the `Task` / `Agent` line and added `TaskOutput, TaskStop`, sub-agents spec §16.5; background
  Bash maps `TaskOutput` / `TaskStop` to themselves instead of "not available", spec §4.4; background sub-agents name `SendMessage` as a
  same-name tool instead of "`Agent` with `resume`", agent map spec §4.2): a
  snapshot keeps its text and reconstructs byte for byte; a conversation's next run writes a new snapshot (the map differs) and the request
  gets the "The following tool-name map now applies:" notice, all from the log. `reconstruct.test.ts` "an old snapshot keeps its old map
  text; a new snapshot gets the new one" pins this; run the zero-drift tests before and after any change to `claude-tools.ts`.
- Full-run replay copies the run's `skills_catalog` (with `toolMap`) unchanged into the eval conversation.
- Zero-drift coverage: `reconstruct.test.ts` "a skill version change mid-conversation, a claude-code skill with the tool map, and a
  compaction: zero drift …"; the phase B acceptance
  `packages/kernel/test/catalog/claude-superpowers.e2e.test.ts` (a superpowers import, `using-superpowers` in the catalog and loaded
  with `Skill` by qualified and plain name, then every `model_call` reconstructed with `drift: []` and equal to what the provider
  received, and a full-run replay sending the same requests).
  Both capture provider requests with `packages/kernel/test/helpers/provider-capture.ts`.
