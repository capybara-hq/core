# Run loop detection (#2368)

## Decisions

Keep unlimited steps and the existing subagent token budget defaults. Detection controls
cost and makes a stuck run visible. It grants no authority. The maintainer chose a 30 minute
response window, superseding the initial proposal. Ship deterministic checks first and an
opt-in model second. Only changesets join the release train.

## Step boundary

In live prepare, honor cancellation, shutdown, deadlines and existing wrap-up first. Before
absorbing messages, inspect the previous complete step of this run. Never dispatch a tool to
obtain evidence. Exclude unfinished calls, partial drafts, final answers and compaction.
Use a bounded suffix of durable steps, keyed by run and step, recoverable on another worker.
Normalize JSON by recursively sorting object keys, preserving arrays and primitive types.
Compare ordered batches as one step. Ignore transport ids. Reset the window after a continue
or newly absorbed human input. Changed successful results count as progress. Never store
additional copies of arguments, text or errors for detection.

Default enabled. Detect five consecutive equal tool signatures, four repetitions of distinct
A/B pairs, four equal nonempty trimmed assistant texts or four equal tool failures.
Do not treat repeated boilerplate accompanying productive work as a loop. Platform settings
supply defaults and an org may override or reset them. Bound counts to 2..32, re-read effective
settings at step boundaries and keep a pending decision valid across settings changes.

## Resolution

Only an explicitly human-triggered web chat root can wait. Classify from durable trigger,
source, kind and automation lineage, independently of approvals. A wake, channel, automation
(including trial) or child fails with run_failed and code run.loop_detected. Show a localized
reason with or without a channel draft, preserve the cause in automation history and child
delivery and retain existing failure accounting and trial exceptions. Settle only absorbed
input, including after recovery. Leave new messages for the next eligible turn.

Use a durable decision scoped to the run and offending step. Show the reason and Continue
or Stop in the existing chat action pattern on all sizes. Only the authorized person may
decide. Suspend releases the worker slot and conversation lease. Continue consumes the
decision once and resets evidence without replaying tools. Stop uses normal abort. Expiry
after 30 minutes ends with the loop reason. Recheck races with suspension, stop, timeout,
lease loss and duplicate decisions. Use the normal outbox for owed timeout and resume jobs.

## Replay and optional check

No hint or decision enters the main prompt. Render a neutral English failure category through
the logged outcome note and its existing sequence and drift checks, including compaction.
Reconstruction uses recorded evidence only. Eval loops neither ask people nor run detectors.
Preserve the exact recorded child result. New model-visible input requires a logged record
and matching drift handling.

Phase two adds an org-selectable enabled chat model, off by default. After 12 steps without
progress (configurable), at most once per such window, classify only bounded counts, equality
patterns and success flags. Never send raw text, ids, names, parameters or outputs. No tools.
Record the bounded request, purpose, outcome and usage with price and currency separately
from the main history. Persist intent before dispatch, fence results, skip uncertain calls
after takeover. A positive verdict uses the same resolution. Missing models, invalid replies
or timeout leave deterministic detection active. Honor cancellation and model availability.

## AGENTS.md rules touched

- Runtime and replay. Keep history append-only and run reconstruction before and after changes.
- Multi-replica discipline. Org-scoped fenced transactions, durable state and transactional outbox.
- Migrations. Additive SQL with forced RLS for org tables. Keep applied files immutable.
- Web and channels. Design components, bilingual UI, authenticated decisions and durable delivery.
- Models. Record priced usage, reject disabled models and avoid provider retries.
- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
