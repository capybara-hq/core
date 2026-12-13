# A run's stop is durable state

**Status.** Proposed for maintainer review. Source: design review 2026-11-30, finding
`stop-intent-in-redis` (medium); audit [#1434](https://github.com/capybara-hq/core/issues/1434),
Wave A. The proposal (intent in PostgreSQL, a fence at the step boundaries, the bus only as a
wake-up) was agreed before this spec; this spec fixes the details. Small enough for a single PR
after approval: no separate plan unless review asks for one.

## Starting point

Verified on core `origin/main` at `d5ac3cee5` on December 5.

- A stop is a Redis key `capk:run-abort:<runId>` with a one-hour TTL plus a bus message on
  `run.abort` ([abort.ts](../../../packages/kernel/src/runtime/abort.ts#L10-L12),
  [`request`](../../../packages/kernel/src/runtime/abort.ts#L64-L77)). `requestIfAbsent` writes
  it with `SET NX`; `requested` reads it; `watch` subscribes, then reads it once.
- Writers:
  - a person's stop, [`abortRootRun`](../../../packages/kernel/src/conversations/conversations.service.ts#L3163),
    through `RunControl.requestAbort`, for a queued run and for a running one;
  - the offboarding `run-stop` job ([`stopRun`](../../../packages/kernel/src/orgs/offboarding.ts#L530)),
    with `by: null`, for a deleted conversation's run, a queued run and a running one;
  - a parent's stop and the sub-agents wait timeout, [`Waits.stopRun`](../../../packages/kernel/src/runtime/waits.ts#L867)
    (from `stopChildren` and `stopTree`; `detail: wait_timeout`);
  - an idle compact run preempted by input, [`RunQueue.supersede`](../../../packages/kernel/src/runtime/run-queue.ts#L666)
    (`requestIfAbsent`, `reason: superseded`).
- Readers:
  - the run loop and the compaction run ([`watch`](../../../packages/kernel/src/runtime/run-worker.ts#L971),
    [`watch`](../../../packages/kernel/src/runtime/run-worker.ts#L1211)), which abort an in-process
    `AbortController`;
  - a sub-agent still queued when its worker takes it ([`requested`](../../../packages/kernel/src/runtime/run-worker.ts#L565));
  - the suspend handshake ([`Waits.suspend`](../../../packages/kernel/src/runtime/waits.ts#L169)):
    a stop that arrived between suspending and `waiting` sits only in the key.
- Because the key is not in the transaction that reads the run's status, every writer runs a
  ladder: `abortWaiting`, else `abortQueued` after the key, else `abortIfOrphaned`, else hold the
  tree, write the key, re-read `status` and try `abortWaiting` again
  ([`abortRootRun`](../../../packages/kernel/src/conversations/conversations.service.ts#L3163-L3214);
  offboarding repeats it with a throw for retry). A stop older than an hour on a run that never
  heard it is lost.
- The run fence already reads the `runs` row in every fenced transaction of a claimed run
  ([`RunExecution.claimed`](../../../packages/kernel/src/runtime/run-execution.ts#L130-L146)),
  and the run's model request is logged (`model_call`) in its own transaction before the provider
  stream opens ([model-call.ts](../../../packages/kernel/src/runtime/model-call.ts#L2531-L2598)).

## Decision

A stop is a column set on the `runs` row, written in the stop request's transaction under the
kernel's one global lock order, defined in
[run fence lock order §4](2026-12-05-run-fence-lock-order-design.md#4-global-lock-order): a stop
takes level 9 (tree root conversation), 10 (conversation), 11a (decided rows) and 11b (run), in
that order, and nothing else. The worker learns of it at the next fence it passes; the bus message only makes that sooner.

### Schema

One migration (next free number, `NNNN_run_stop_intent.sql`):

```sql
ALTER TABLE capybara.runs ADD COLUMN IF NOT EXISTS stop_requested_at timestamptz;
ALTER TABLE capybara.runs ADD COLUMN IF NOT EXISTS stop_requested_by text
  REFERENCES capybara.accounts(id) ON DELETE SET NULL;
ALTER TABLE capybara.runs ADD COLUMN IF NOT EXISTS stop_cause text
  CHECK (stop_cause IN ('person', 'parent', 'wait_timeout', 'superseded', 'departed'));
-- account deletion's ON DELETE SET NULL looks runs up by stopper, never a scan
CREATE INDEX IF NOT EXISTS runs_stop_requested_by_idx ON capybara.runs (stop_requested_by)
  WHERE stop_requested_by IS NOT NULL;
```

`stop_cause` replaces the pair `RunAbortDetail` / `RunAbortReason` plus the null account: `person`
(a person's stop, `stop_requested_by` set), `parent` (the kernel on a parent's behalf),
`wait_timeout`, `superseded`, `departed` (offboarding). The `run_aborted` payload is derived at
the terminal write, unchanged on the wire (`byAccountId`, `reason`, `detail`). Everything
model-visible (`reason: user`, `detail`, the "stopped by the person" versus "parent's stop" note a
sub-agent reports) is derived from `stop_cause` alone, never from whether `stop_requested_by` is
null: an account deleted between the stop and the terminal write nulls the column (and
`byAccountId`) but never changes what the model sees. Today's code infers the parent's stop from a
null `byAccountId` (`waits.ts`, sub-agents spec §4.4); that inference moves to `stop_cause`.
Reads by run are by primary key; the one partial index serves account deletion. Expand-only;
`runs` already has its RLS policy.

### Writing a stop

`RunStop` (replaces `RunAbort`, same module) has one transactional entry:

`request(runId, cause, byAccountId, { ifAbsent })` — joins the caller's transaction or opens one;
locks the tree root, the run's conversation, the run's open decided rows (its approvals and
questions, needed when it is waiting) and then the run row (levels 9, 10, 11a, 11b of the global
order); returns the run's status after the write. A stop never locks rows of another tree: a
caller stopping runs in several trees (offboarding) opens one transaction per run.

- `UPDATE runs SET stop_requested_at = now(), stop_requested_by = $by, stop_cause = $cause WHERE id
  = $1 AND status IN ('queued','running','waiting')`, plus `AND stop_requested_at IS NULL` for
  `ifAbsent` (the superseded stop never relabels a person's). A person's stop over a kernel one
  overwrites, as today.
- In the same transaction, by status: `queued` → ended `aborted` (today's `abortQueuedIn`);
  `waiting` → ended as `abortWaitingIn` does (wait cancelled, open `Agent` calls closed, IM card
  delivery owed); `running` → nothing more, the worker ends it. A person's stop of a root also
  writes `tree_stopped_at` here (`holdTree` today, a separate transaction).
- After commit: `bus.publish("run.abort", { runId })` (`afterCommit`, a hint whose loss is
  harmless), checkpoint deletion for a run ended here (as today), and `childFinished` for a
  sub-agent ended here.

The callers collapse to one call each: `abortRootRun` reads the active run and calls `request`;
the ladder (`abortQueued` after the key, the re-read for `waiting`) goes. Offboarding's
`run-stop` job calls it with `departed`; its "still queued, retry" throw goes because the status
change and the stop are one transaction. `Waits.stopRun` writes the children's stops through it
(`parent` / `wait_timeout`) under the tree root it already holds. `abortIfOrphaned` stays as the
fast path for a run no worker holds, now after the intent is committed: if it loses a race the
intent is still there for whoever claims the run, and `run-orphan-check` ends an orphaned run whose
`stop_requested_at` is set as `aborted` (with its cause) instead of re-queuing it.

### The fence

`RunExecution.claimed` selects `stop_requested_at, stop_requested_by, stop_cause` with
`execution_id` (no extra statement). When the stop is set:

1. It aborts the run's in-process `AbortController` with the stored cause (idempotent). Any fenced
   transaction thus delivers the stop even when the bus message was lost.
2. A transaction opened as a **step boundary** (`@Transactional({ ..., boundary: true })`, a new
   `TransactionOptions` field the fence receives) is refused with `RunStopRequested` (like
   `ExecutionRevoked`, before any domain write). Other fenced transactions proceed: the results of
   calls already running, the abort's own writes, checkpoints and the terminal write must land.

Boundary transactions, the points at which a stopped run starts nothing new:

| Point | Transaction |
|---|---|
| Run claim | `RunExecution.claim`: its `UPDATE runs SET execution_id` adds `AND stop_requested_at IS NULL`; a stopped run is finished `aborted` without a quota slot (replaces the queued sub-agent check at `run-worker.ts:565`) |
| Model call start | `StepLog.appendWithSpecs` writing `model_call` (also the compaction run's summary request and the wrap-up call); refused → no request is sent |
| Tool call start | each call's admission commit (`ToolPipeline.withOrgToolAdmission`'s `commit`), so a stop between two calls of one step refuses the next; refused calls get the stopped result the abort path writes today |
| Sub-agent dispatch | the dispatch transaction creating the child conversation, run and `subagent_dispatches` row, foreground, background and fork alike |
| Background task launch | the transaction inserting a `background_tasks` row (`BackgroundTaskStore`, `background/store.ts`) |
| Suspend | `Waits.suspendIn`'s conditional `running → waiting` adds `AND stop_requested_at IS NULL`; zero rows with the stop set → the run ends `aborted` (replaces `requested` at `waits.ts:169`) |

Running background tasks are the conversation's, not the run's: a stop does not end them, as
today. A long model stream or tool call with no transaction in flight is stopped by the bus hint;
without it, by the next fenced write, and at the latest by the **stop poll**, which bounds a lost
hint to one poll interval instead of the key's TTL:

- It runs from the run's own context, started inside `RunExecution.withClaim`, so it executes under
  `withOrgScope(claim.orgId)`. (The Redis lock watchdog that renews the conversation lease runs
  outside any org scope; there, a read of `runs`, which forces RLS, silently returns no row.)
- It is decoupled from lease renewal: renewal never awaits it, so slow PostgreSQL never delays a
  lease. The poll has its own cadence (`jobLockMs / 3`), schedules its next tick only after the
  previous read settles (no overlap), bounds each read with a statement timeout, logs a failure and
  tries again next tick.
- When it reads a set `stop_requested_at` it aborts the run's controller with the stored cause,
  exactly as the bus hint does. It ends with the run.

### Waking

`watch` becomes `RunStop.watch(runId, onStop)`: subscribe to `run.abort`, then read the row once
(the subscribe-then-read order stays, so a stop committed before the subscription is seen). A bus
message carries only `runId`; the subscriber re-reads the row and acts only on a set column, so a
stray or duplicated message does nothing.

## Multi-replica behavior

- The stop and the status it acts on are one transaction under the run row lock: whichever of
  stop, suspend, resume or claim commits first, the other sees it. There is no window with no
  subscriber, so the suspend handshake and the re-read go.
- Any replica's API can write a stop; any replica's worker reads it at its fence. Redis is no
  longer needed for correctness of a stop (it still carries the hint and the conversation lease).
- A revoked execution (lost lease) and a stop are independent: the fence checks `execution_id`
  first, so a revoked worker never writes the abort; the new holder reads the stop at its claim.
- Nothing lives in process memory beyond the `AbortController` of a run the replica holds, which
  is re-derived from PG at every fence.

## Rollout

Pre-0.1.0, no compatibility layer. The new release reads only the columns; it never reads the
Redis key and never writes it. During a rolling upgrade a stop sent through a replica of the
previous release writes only the key and the bus message; a new worker ignores both (it re-reads
the row), so that stop is not honored. The run stays visibly running and the person stops it again
through any upgraded replica. Old workers still running a run during the overlap hear the new
release's `run.abort` message only if they parse `{ runId }` without a `byAccountId` as "stopped
by nobody" (they do: `parseBy` defaults to `null`), so their runs stop too, attributed to no one.
Leftover keys expire within an hour. No reader, job or note for the old key.

## Tests

- Unit (`run-execution` fence, kernel-unit list): a boundary transaction with the stop set throws
  `RunStopRequested` before the body; a non-boundary one runs and aborts the controller once.
- Integration (replacing the Redis-based cases in `waits.test.ts`, `subagents/cancel.test.ts`,
  `idle-preemption.test.ts`, `offboarding-outbox.test.ts`, `conversations.http.test.ts`):
  - stop of a queued, a running, a waiting run: one transaction each, the run row and
    `run_aborted` payload carry the cause; a queued sub-agent stopped before its worker takes it
    never takes a quota slot;
  - stop while suspending (the run inside `suspendIn`, held at the run row): the stop waits, then
    ends the waiting run; and the reverse order;
  - stop with the bus publish dropped (test seam on the bus): the run stops at its next boundary,
    and a run streaming with no writes stops at the next stop poll, under the org scope with
    `db.rls` enforcing (the poll sees the row);
  - the stop poll blocked on PG (test seam holding its read) never delays lease renewal;
  - an account deleted after its stop and before the terminal write: `byAccountId` null, the
    model-visible note unchanged (`person`), and the deletion uses the partial index;
  - `ifAbsent`: a superseded stop after a person's leaves `person`; a person's after a superseded
    one overwrites;
  - every boundary in the table refuses after a stop (one case each, the model-fake script holding
    the run just before the boundary);
  - a stop older than the former TTL (clock seam) still applies.
- Dual-replica (`container` list, new `run-stop.dual.test.ts`): replica A's API stops a run held
  by replica B's worker, with B's bus subscription cut: B stops at its next fence. A stop racing B's
  suspend on two replicas, 50 iterations, ends `aborted` with no orphaned `waiting` run. Waits
  target backends and events, no sleeps.

## Decisions (maintainer, 2026-12-05)

1. **The stop poll is kept**, running in the run's org scope and decoupled from lease renewal
   (see "The fence").
2. **Overlap behavior is accepted without a release note:** a stop sent through an old replica
   during the rollout window is not honored and the person stops again.
3. **`departed` stays internal**, mapped to today's payload. Surfacing it would change model input
   and need a `DriftReason`.

## AGENTS.md rules touched

- **Multi-replica discipline: state whose writer and reader may be in different processes never
  lives in process memory; use Redis / PG.** Strengthened: a stop moves from a Redis key with a
  TTL to a PG column; Redis keeps only the hint.
- **Writes run in `@Transactional()` methods; `afterCommit` only for hints whose loss is harmless.**
  The stop is written in the request's transaction; the bus publish becomes such a hint.
- **Migrations:** one expand-only file adding nullable columns and a partial index to `runs`
  (already RLS-forced).
- **Multi-replica discipline: every query on a kernel table with `org_id` runs under an org
  scope.** The stop poll runs inside the claim's org scope, not in the lock watchdog.
- **Runtime and replay: new model-visible input needs a `DriftReason`.** None needed: the
  model-visible stop note is derived from `stop_cause` and stays as today.
- **Tests:** the new dual-replica test joins `packages/kernel/test/container-tests.json`; the new
  unit case joins the kernel-unit list.
- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
