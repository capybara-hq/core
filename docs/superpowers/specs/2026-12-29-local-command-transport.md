# Owner controls for a live local conversation

Part of #2410. This is the transport gate in the
[session command design](2026-12-28-local-session-commands.md).
See the [delivery plan](../plans/2026-12-29-local-command-transport.md).
The contract below is proposed. This document enables no operations.

## What the owner can do

Typing a leading slash in a local conversation can request a catalog for that
conversation. A row supplies plain text usage and an explicit availability
state. A suggestion never sends a prompt. Choosing a row fills a draft.
The owner can deliberately send literal text. Unsupported commands stay
unavailable with a reason. Preserve the draft when a read or operation fails.

The first executable family is the reviewed Codex goal adapter. A verified
live read can supply goal status, objective and available actions. Setting
requires an absent goal, resuming requires a paused goal, and both require
an idle conversation and fresh permission for work. Show the existing goal
before a separate clear confirmation. Clearing does not interrupt work.
Pausing changes only an active goal. Preserve complete, blocked, usageLimited
and budgetLimited separately. A refused transition never replaces a goal.
The existing Stop gesture uses the two independent results in the
[Stop table](2026-12-28-local-session-commands.md#stopping-a-codex-goal).

Claude and ACP catalogs are evidence about the current session. Keep their
commands inspectable even when no safe operation mapping exists. Preserve
argument support separately from a hint. Never infer that every name accepts
arbitrary text, or add Codex syntax to another provider. A collision with
a native action requires an explicit source choice. Never send the contents
of an operation as chat on failure.

## Private transport

Use an optional capability on conversation-target@1. Older targets without
it yield unsupported. The SDK owns the closed request and response unions
and runtime decoders. Require the same validation in both isolation modes.
Only the enrolled owner's interactive web session may call these local
control routes. Exclude each from platform operations with the personal
device consent rationale. Reject API tokens, model tools, shares, service
identities, other accounts and org admins acting for another user. Scope
lookups by org, owner and conversation, including result polling.
Require decisionSessionAccountId at the interactive entry point. The
generic requireUser check alone also admits a personal access token. Denied
lookups must not reveal whether someone else's conversation exists.

- GET /conversations/:id/local-commands reads a live catalog on demand.
  GET /conversations/:id/local-goal is a separate explicit read. Neither
  starts, wakes, installs, scans or resumes a service. Use no-store, cancel
  superseded reads, and never prefetch them on list or page entry.
- POST /conversations/:id/local-operations accepts clientOperationId,
  revision and one typed action. GET /conversations/:id/local-operations/:idempotencyKey
  reads its result using that same clientOperationId. Use canonical UUIDs
  for both the client key and the opaque server revision. Only goal.set
  accepts objective and optional tokenBudget. The other shapes are
  goal.pause, goal.resume and goal.clear. Require a fresh explicit clear
  confirmation bound to the displayed goal revision. For goal-aware Stop
  use the same receipt channel with the separate shape below.
- Reject unknown properties, malformed strings, blank objectives, NUL,
  unpaired surrogates and unsafe integers. Bound objective to 4096 UTF-8
  bytes and tokenBudget to a positive safe integer when supplied. Preserve
  accepted text exactly. A goal read distinguishes absent, present and
  unavailable. Reject malformed or oversized observations, including
  unsupported goal states. Never truncate an objective and act on the prefix.
- Catalog entries use the earlier name, display, hint, duplicate, count and
  byte limits. Tag origin as claude, acp or reviewed Codex controls. Explicitly
  returned empty is distinct from unknown. Use closed unavailable reasons
  for unsupported, disconnected, stale, pending decision and denied. Never
  display driver errors verbatim. Provider method names, executable paths,
  account identity, device handles, working directories, thread and turn
  IDs, policy decisions and origin are never browser arguments.

## Freshness and authority

### Existing service only

Add separate internal HostInvocation cases for reads, owner actions and
pinned Stop. Issue a single-use permit bound to the normalized request,
operation ID, exact action and input, authority scope, observed binding,
expiry and dispatch fence. Enforce it at local admission and the existing
host boundary in both isolation modes. Consume it once at handoff. No
alternate caller, generic hostRequest, ensureHostService or other callback
can reuse it. Even ifRunning performs an ensure probe, so keep that path
out of this protocol. For suspended services, only allow an explicitly
validated pinned interrupt under the existing stop authority. Extend the
closed stop shape and checks in both sandbox/service/running-access.ts and
dial-in/relay/isolated-facts.ts. Never drop the pin while rebuilding a
request. Never use suspended access to mutate a goal. Report goal state
as unknown when a valid read or pause is unavailable.

Each call passes an SDK person handle minted by the kernel for the current
owner, the conversation and the selected local device. Use a dedicated
existing-service call that cannot ensure or create a process. Bind the call
to the approved host instance. The daemon supplies an opaque observation
revision scoped to a process generation, driver, thread, current turn,
catalog and goal generation. Advance on every relevant update, including
equal-valued goal notifications and transitions away and back. Late or
malformed snapshots invalidate only their own generation. Fetching an
observation must not itself authorize a mutation.

Issue a short-lived server revision in PostgreSQL with a 30 second maximum
from the start of the read, measured by the database clock. Use a per-scope
monotone read sequence reserved before dispatch. Accept a result only if
the scope and latest read sequence still match at return. Keep separate
read sequences for catalog and goal. Mutations require the goal revision,
with the catalog generation in its binding. Invalidate on owner, enrollment,
policy epoch, extension grant, mode, project directory, model, placement,
machine incarnation, service digest, tree, thread, turn or generation changes.
A reconnect always requires a new observation. Check the actual daemon
binding on invocation even inside the freshness window. Do not rely on a
timer or the sidebar liveness receipt for authority.

Recheck membership, original owner, personal device, live conversation,
admitted mode, working directory, policy, placement, approved files, pending
requests and expected generation at acceptance and dispatch. No ordinary
goal mutation while an answer or permission is pending. At the daemon
revalidate immediately before sending and after every await. No control
may settle an approval or change workspace, mode or login ceiling.

## Single delivery and reconciliation

Use org-scoped tables with forced RLS. Under the conversation lock, inside
a transaction, bind the owner key to the exact action, input and revision.
A repeated identical key returns its current receipt even after the revision
expires, subject to current read authority. Reject key reuse with different
input. Consume the revision once. Serialize outstanding operations per
conversation. Persist intent and a deterministic outbox job atomically.
Use identifiers only in the job. Keep the objective out of URLs, telemetry,
logs, errors, passive observations, conversation titles and model history.
Seal temporary input using platform secret storage. Keep only a keyed
request fingerprint for comparison after deleting input. Never put the
objective into idempotency keys.

Allocate an increasing dispatch fence per conversation under the same lock
as the claim. Serialize ordinary sends, set, resume, and provider continuations
against this admission. The daemon serializes handoffs per live binding.
Reserve a local processing slot before the final live database claim check.
At actual handoff require the same unexpired dispatch claim, permit, current
authority, generation and expected state. Reject obsolete or reused fences.
The daemon records the accepted fence before the first effect, never yields
between its last local check and sending, and refuses old frames even after
a reconnect. Replacing the daemon retires its incarnation. A new instance
cannot inherit old permits. The local fence is only an additional rejection
check. Authoritative claims remain in PostgreSQL.

A worker takes the conversation lock outside the transaction and commits
a conditional queued-to-dispatching claim before the external call. One
winner may send. Check expiry again after waiting for locks. Redelivery
may claim an unsent queued job. It may only reconcile a dispatching job.
Never issue a second mutation after a crash, lost acknowledgement, timeout
or revocation. Persist a bounded outcome with no objective. A sweeper
settles abandoned claims as unknown. This leaves a durable admission
barrier. Never reopen dispatch solely on a read, elapsed time or lease loss.
Before accepting conflicting work, send an authenticated higher-fence drain
to the exact live daemon. Require acknowledgement that it rejects all earlier
fences and has no unresolved provider call or autonomous start. A drain
overtaking a stalled worker makes its delayed request invalid. If a provider
outcome cannot be settled, keep the barrier until verified retirement of the
old process and its tree. Require fresh authority and observation after
either resolution. Keep pinned emergency interruption available throughout. Use the existing locked worker
scheduler, and clear temporary input on settlement or expiry. A missing
receipt never authorizes resubmission with an expired revision.

Expose queued, dispatching, confirmed, refused, expired and unknown.
Confirmation requires a matching live goal readback, including the exact
requested values. Clear requires true and an absent readback. On ambiguity
retain unknown and require a fresh read before any new explicit action.
Do not report a subsequent matching observation as proof of causation.
No stale worker may overwrite a newer result. Invalidations cancel unsent
work and prevent any further dispatch under the old authority. An uncertain
in-flight result stays uncertain. Retain deduplication receipts until the
conversation is deleted. Archive, deletion and revocation revoke access to
old bindings and erase pending objective input.

## Autonomous work and Stop

Before set or resume can run, the kernel must durably admit the possible
next tree and account for unsolicited turn starts. A provider-started turn
must bind an active owner-approved goal and the current process, thread,
mode, workspace and tree. Reject unbound or late starts. Stop that exact
work on authority loss. Record each real turn and its usage once, without
fabricating human input or attributing output to a previous turn. Do not
earn first-exchange title eligibility from autonomous work.

### Separate the owner gesture from the existing abort operation

The platform tool conversations.abort, API clients and legacy web abort
retain the existing interrupt-only contract. Their call to external.stop
and the target's void stop callback cannot pause a goal, establish user
origin or confirm a device outcome. Never infer a gesture from a queued
abort, a message interrupt flag or a command string.

For the interactive owner's single Stop button on a supported live Codex
conversation, use POST local-operations with clientOperationId, action
goal.stop and an opaque active-turn revision from the owner conversation
read. Issue that revision independently of the goal catalog. Bind it to
the exact admitted tree, device incarnation, process generation and current
turn. Check those identities again at claim and immediately before the
driver interrupt. Never resolve a queued Stop against whichever turn is
current later. A stale pin refreshes the display without targeting a new
turn. On ordinary turns use the existing interrupt semantics. Never fall
back to a second abort after a possible dispatch.

The owner-only stop intent is separate from the ordinary mutation queue.
It may preempt unsent actions and cannot wait behind a goal read, provider
acknowledgement or pending answer. Invalidate unsent starts and fence
in-flight outcomes without resending. Take a durable unique claim for
the pinned turn, even across different client keys. The new typed driver
callback receives one scoped request with independent pause and interrupt
decisions. Pause only for the exact goal revision owning the pinned turn.
If that binding changes, withhold pause and interrupt only the unchanged
pinned turn. Neither effect may be replayed after an ambiguous handoff.

Return an accepted receipt and expose the same owner-only result GET.
Record goal readback and turn outcome separately, including unchanged,
unknown and successor observations as defined by the Stop table. The UI
must never convert HTTP acceptance into confirmed success. Preserve both
facts on refresh. Never expose the goal through the platform abort result.

Stop remains available during pending questions and in the absence of
catalog support. Capture the exact expected turn and process at the stop
request. When a goal owns it, bound pause by the existing deadline and
reserve time for interruption. A failed goal read must not prevent stopping
that same turn. Never target a successor. Report observed goal state and
turn termination independently. Keep existing dependent stops and
revocation fences. An ordinary Stop never resumes, clears or creates a goal.

## AGENTS.md rules touched

- Use SDK types and runtime validation across isolation boundaries. Changes
  to the published SDK require its generated API report and a changeset.
- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
- Scope every row by org. Apply immutable SQL migrations with RLS enabled
  and forced. Dispatch transactionally and never store shared state in memory.
- Preserve owner-bound device access, grant epochs, admission limits,
  append-only replay, human decisions and transactional dependent stops.
- Use route schemas or reviewed exclusions, shared design components and
  localized UI. Do not expose a widening operation through the platform tool.
