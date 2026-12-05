# Run state the kernel records, not the web guesses

Date: 2026-12-05. Status: draft for maintainer review. Issue:
[#1434](https://github.com/capybara-hq/core/issues/1434) (Wave A), finding
`client-heuristics-for-server-order` of the 2026-11-30 design review (5th time, medium).

## 1. Why

The web derives three facts from timers because the kernel does not record them:

| Guess | Where | What it stands in for |
|---|---|---|
| `DRAFT_RETRY_MS = [0, 100, 200, 400, 800, 1600]`, then `DRAFT_SLOW_RETRY_MS = 5000` | [`apps/web/src/lib/live-drafts.ts`](../../../apps/web/src/lib/live-drafts.ts) | The draft in Redis lags the published delta by up to `DRAFT_FLUSH_MS` (200 ms, [`runtime/run-drafts.ts`](../../../packages/kernel/src/runtime/run-drafts.ts)): a delta goes out at once, the draft holding it is written at most once per window. A viewer that sees a gap reads the draft and may get one that is too short, so it retries. |
| `AWAIT_RUN_MS = 60_000` (`awaitedMessage`, `awaitingRun`) | [`apps/web/src/lib/timeline.ts`](../../../apps/web/src/lib/timeline.ts) | A sent message gets a `runs` row with status `queued` (`RunQueue.ensureRunIn`, [`runtime/run-queue.ts`](../../../packages/kernel/src/runtime/run-queue.ts)) but no event. A run can stay queued for a long time: the org or member quota is full (`QUOTA_FULL_DELAY_MS` requeue in [`runtime/run-worker.ts`](../../../packages/kernel/src/runtime/run-worker.ts)), the conversation lock is busy, or the workers are behind. The log shows nothing until `run_started`, so the tab guesses for 60 s from its own clock. A second tab, or a reload, never knows. |
| `TREE_PROGRESS_MS = 1500`, `TREE_TRAILING_READS = 3` | [`apps/web/src/lib/subagents.ts`](../../../apps/web/src/lib/subagents.ts) | The end of an agent below the root's children reaches no event of the root's log. Its last `subagent_progress` can arrive before its run's end commits, so the open map re-reads the tree up to three more times. |

`composerWait` and `activeRun` also re-derive the run state from `run_started` and the terminal
events. That part is sound (it reads the log), but it cannot see a run that has not started.

The UI's run state is a client inference that can disagree with the kernel. The fix: the kernel
records each fact where the web can read it in order, and the web deletes the timers.

## 2. Decision

### 2.1 `run_queued`: a run exists before it starts

Every new agent run writes a `run_queued` event in the same transaction that inserts its `runs`
row:

```ts
run_queued: { triggerSeq: number; trigger?: "message" | "wake" | "compact"; compactOrigin?: "idle" }
```

- `run_id` is the new run's id. `trigger` and `compactOrigin` mean the same as on `run_started`.
- Writers: every `insertInto("runs")` of the runtime. That is `RunQueue.ensureRunIn` (chat),
  `childWakeIn` (sub-agent wake), `startCompactionIn` and `startIdleCompactionIn` in
  `run-queue.ts`, and the sub-agent dispatch ([`runtime/subagents/dispatch.ts`](../../../packages/kernel/src/runtime/subagents/dispatch.ts)).
  One helper, `insertRunIn`, writes the row and the event together, so no later caller can forget
  the event. Eval runs (`evals/run-replay.ts`) write none: the eval worker drives them directly in a
  hidden conversation.
- Idempotency key: `run_queued:<runId>`.
- A run that resumes from `waiting` to `queued` writes no new `run_queued`. The decision event
  (`approval_decided`, `question_answered`) already shows it.
- A queued run that ends before it starts already writes `run_aborted` (`abortQueuedIn`,
  `endQueuedIdleIn`, `abortIfOrphaned`). So every `run_queued` ends in exactly one terminal event,
  with or without a `run_started` in between.
- An idle compact run does not move `updated_at`, the same as its other events do today
  (`EventLog.write`).

### 2.2 `message_held`: an unconsumed message that no run will take on its own

The kernel owes a run for every unconsumed `user_message`. The message transaction owes the
ensure-run backstop job, and each run's finish calls `ensureRun` again. So the only messages that
stay unconsumed with no run coming are the ones `ensureRunIn` refuses on purpose while the
conversation can still be read:

- `subagent_stopped`: the sub-agent's last run was stopped, or a person's stop holds its tree
  (`tree_stopped_at`). Its parent starts it again later (`childWakeIn`).
- `agent_deleted`: the agent was soft-deleted. The conversation is hidden from lists, but its page
  can still be open.

`ensureRunIn` writes, in its transaction:

```ts
message_held: { upToSeq: number; reason: "subagent_stopped" | "agent_deleted" }
```

with idempotency key `message_held:<upToSeq>:<reason>`. The backstop job and every later
`ensureRun` call then write nothing new. A later `run_queued` whose `triggerSeq` is at least
`upToSeq` releases the hold. A deleted conversation and an org that is not live write nothing,
because nobody can read them.

The review asked for `message_queued` and `message_rejected`. This spec does not use those names
because:

- "queued" already names `conversation_queue` items (UI refresh B §5.7). Those are PG state and
  reach the web as `changed: queue`.
- `run_queued` already says which messages a run will take (everything up to `triggerSeq`).
- Nothing is rejected for good: a stopped sub-agent takes the message when its parent starts it.

### 2.3 Drafts written with every delta

`streamSink` stops holding the draft in memory. Each delta's draft write and its publish go out as
one Redis `MULTI` on the bus connection (`ctx/bus.ts` publishes on the same client).

**Keys.** Every key of a run's draft carries the hash tag `{<runId>}`, so all of them hash to one
slot and stay in one slot on a Redis cluster:

| Key | Type | Written by |
|---|---|---|
| `capk:run-draft:{<runId>}:step` | string, the current step number (the pointer) | every delta's `MULTI` (`SET`) |
| `capk:run-draft:{<runId>}:<step>:text` | string | `text` deltas (`APPEND`) |
| `capk:run-draft:{<runId>}:<step>:thinking` | string | `thinking` deltas (`APPEND`) |
| `capk:run-draft:{<runId>}:<step>:tools` | hash: call id to `{ name, base?, verdict?, truncated? }`, in first-seen order | `tool_start`, `tool_base`, `tool_base_verdict` (`HSET`) |
| `capk:run-draft:{<runId>}:<step>:tool:<callId>` | string, the call's input | `tool_input` deltas (`APPEND`) |

**Writes.**

- Each delta's `MULTI` holds, in order:
  - its write (`APPEND` or `HSET`);
  - `SET` of the step pointer;
  - `EXPIRE` of the keys it touched and of the pointer;
  - `PUBLISH` of the delta.
- `step_reset` and `step_end` delete the step's keys in the same `MULTI` as their publish, or alone
  when nothing is published.
- The `capk:run-draft-steps:<runId>` set is gone. The pointer replaces it, because a run streams one
  step at a time.

**Reads.** `RunDrafts.read` runs one Lua script with the pointer as its declared key. The script:

- reads the pointer;
- reads that step's `text`, `thinking` and `tools`;
- reads the `tool:<callId>` input of each call the `tools` hash names.

Redis runs a script atomically, so the reader never sees a pointer from one delta and a channel from
another. The script reads keys it derives from the pointer and the hash. Those keys share the
pointer's `{<runId>}` tag, which a cluster requires, so they are always in the same slot. A `MULTI`
cannot do this because its reads depend on earlier reads.

**What this guarantees.** Redis runs a `MULTI` in order. So a reader that has seen a delta at
`offset` N gets a draft of at least N plus the delta's length.

**What goes away.** `DRAFT_FLUSH_MS`, the trailing timers and the held map. Redis still gets one
round trip per delta, as it does today.

**Naming rules.** The braces and colons are fine. These keys are not BullMQ queue names, so the
no-`:` rule for queue names and job ids does not apply. BullMQ uses its own `bull:` prefix, so its
keys never collide with `capk:`. The throttler already hash-tags its keys the same way
(`throttler:{<key>}:…`, `infra/throttler/redis-throttler-storage.ts`).

The `RunDraft` shape that `GET …/runs/:runId/draft` and the stream's `event: draft` frame return
does not change. The kernel keeps `DRAFT_TOOL_INPUT_MAX` by tracking the step's byte count in the
sink. Past the cap, it still only publishes and marks the call `truncated` in the hash.

### 2.4 `changed: tree`: the tree moved, read it now

A sub-agent run's state transition publishes `{ kind: "changed", what: "tree" }` on the topic of
every ancestor of its conversation, in `afterCommit`. The transitions are queued, started,
waiting, resumed and every terminal end. The topics are the same set `subagent_progress` uses
(`runtime/subagents/progress.ts`). `tree` joins `CONVERSATION_CHANGES`.

This is a hint, not a log event:

- The tree is PG state (`runs`, `conversations`), and `changed` frames already announce state
  outside the log.
- A grandchild's state must not enter the root's log. The root's log holds what the root's model
  can see about its own children.
- A lost hint costs a stale chip until the next root event, progress frame or reconnect. The web
  reads the tree again on each of those.

`subagent_progress` keeps carrying the step and tool counts as data. It no longer triggers tree
reads.

## 3. What the web does

| Signal | Web |
|---|---|
| `run_queued` | `activeRun` opens at `run_queued` or `run_started` and closes at the run's terminal event. A queued run that has not started shows the working line with a 排队中 / Queued label instead of the spinner text. `composerWait` treats it as active, not waiting. |
| unconsumed `user_message`, no active run, no `message_held` | The working line shows. There is no timeout: the kernel owes the run, and `run_queued` follows the message's commit within one `ensureRun` call. |
| `message_held` | The message's bubble shows the reason (子智能体已停止 / 智能体已删除), and the working line does not show. A later `run_queued` covering it releases the hold. |
| a gap in the deltas | One `GET …/runs/:runId/draft`. If the step is still short after that read, its deltas are from an attempt that was reset (a `step_reset` follows), or its draft expired (the `assistant_message` follows). The page does not read again. |
| `changed: tree` | Invalidates `agentTreeQuery`, with the in-flight read kept (`cancelRefetch: false`). Progress frames no longer schedule reads. |

Deleted: `DRAFT_RETRY_MS`, `DRAFT_SLOW_RETRY_MS`, `AWAIT_RUN_MS`, `sentHere` and the send-time
bookkeeping behind it, `awaitingRun`, `TREE_PROGRESS_MS`, `TREE_TRAILING_READS` and their timers.
The `pending` count of a view's own unsent POST stays: that is the view's own request, not a guess.

## 4. Event log, model visibility and replay

- `run_queued` and `message_held` are **not model-visible**. They join the "not model-visible"
  list in `runtime/context/build.ts`, next to `run_started` and `run_finished`. That switch is
  exhaustive, so a new type does not typecheck until it is listed. They also join
  `runtime/context/compaction.ts` (not in the transcript), the channel outbound renderer (nothing
  sent) and the trajectory viewer (shown as lifecycle rows, like `run_started`).
- No `DriftReason`. Request building never reads them, and the history sent to the model is
  unchanged byte for byte. Seq numbers shift, but every recorded `toSeq` and `absorbedUpToSeq`
  comes from the same log, so a reconstruction reads the same events.
- Readers that find a run by its `run_started` (`run-outcome.ts`, `idle-arm.ts`,
  `idle-compaction-rules.ts`, `evals/plan.ts`, titles, prompt suggestions) keep doing so, and an
  extra lifecycle event before it changes none of them. The implementation checks each one: a
  reader that takes "the last event" or "the first event of a run" must skip the two new types.
- The drafts and `changed: tree` are not in the log at all.
- Run `pnpm exec vitest run packages/kernel/test/evals/reconstruct.test.ts` before and after. The
  baseline cases now carry `run_queued`, and they must still report empty `drift`.

## 5. Multi-replica ordering

- `run_queued` and `message_held` are appended under the conversation row lock that `ensureRunIn`
  and the dispatch already hold. So their seq is totally ordered with the message and with the
  previous run's terminal event: preempting an idle run writes its `run_aborted`, then the new
  `run_queued`, in one transaction. They reach every replica's stream like any event: the caller
  sends `EventLog.notify(conversationId, toSeq)` after the commit, and each stream reads by seq.
  `ensureRun` returns the `toSeq` it wrote, as it does for a dispatched queue head.
- Drafts: the `MULTI` keeps the draft ahead of its delta on Redis itself, whichever replica runs
  the step and whichever replica serves the viewer.
- `changed: tree` is published after the commit of the transition it announces. A replica that
  reads the tree on it sees the committed state, which is why the trailing reads can go.

## 6. Tests

- Kernel integration (`packages/kernel/test/runtime/`):
  - A message on an idle conversation writes `user_message` and then `run_queued`.
  - With the org quota full, the run stays at `run_queued` with no `run_started` until a slot frees.
  - A stopped queued run ends in `run_queued`, then `run_aborted`.
  - Idle-run preemption writes `run_aborted`, then `run_queued`, in seq order.
  - A message to a stopped sub-agent writes one `message_held` across repeated `ensureRun` calls,
    and the parent's restart writes `run_queued` past it.
- Drafts (unit, on a real Redis in the container project): after every published delta, a read
  from a second client covers the delta's end. `step_reset` empties the step. A read racing a
  burst of deltas across a step change never returns the new step's pointer with the old step's
  text. Every key of a run maps to one cluster slot (`CLUSTER KEYSLOT` equality, unit).
- Dual-replica (`container`): the worker on replica A, the viewer's stream on replica B. The
  viewer sees `run_queued` before `run_started`. A gap read on B covers the delta B saw.
- `changed: tree`: a grandchild's run end publishes on the root's topic after the commit, and a
  tree read on that frame shows it ended.
- Replay: `reconstruct.test.ts` baseline zero drift, with the new events in the logs.
- Web (`apps/web/test/`): `timeline` cases for queued, held and released; `workingLineVisible`
  with no clock input; `live-drafts` does one read per gap; `useAgentTree` reads on `changed: tree`
  and not on progress.

## 7. Decisions (formerly open questions)

The maintainer decided these on 2026-12-05.

1. **Names.** `message_held` replaces the review's `message_rejected`, and `message_queued` is
   dropped (section 2.2).
2. **Why a run waits.** There is no `run_deferred` log event. If the reason for a wait is wanted
   later, it goes in a `runs` column (PG state), announced by a `changed` hint, never in the log.
3. **Draft keys.** A per-delta `APPEND` is accepted. The draft is read atomically with one Lua
   script through a step pointer written in each delta's `MULTI`. The keys are hash-tagged
   `{<runId>}` for a possible Redis cluster (section 2.3).

The shared run helper is `insertRunIn` (section 2.1). The sidebar hint spec (#1452) builds on it and
merges after this one.

## AGENTS.md rules touched

- **Runtime and replay:** applied as written. The two new event types are not model-visible, so
  they need no `DriftReason`, and the zero-drift tests run before and after. No rule text changes.
- **Multi-replica discipline:** applied as written. Facts the web needs live in PG (the log) or
  Redis (the drafts), never in process memory. The draft writer's in-process held map and its
  timers are removed. `changed: tree` is an `afterCommit` hint whose loss is harmless. No rule text
  changes.
- **Web UI:** no new rule. The deleted timers were hand-written polling, which the rules already
  forbid ("Polling is `refetchInterval` on the query").
- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
