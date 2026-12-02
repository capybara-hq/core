# Operations baseline

**Status.** Proposed for maintainer approval in [#1239](https://github.com/capybara-hq/core/issues/1239).
The [implementation plan](../plans/2026-12-02-operations-baseline.md) starts after approval.
The price snapshot ships first in its own PR.

## Starting point

Verified on core `origin/main` at `4fbb62432` on December 2.

- `model_usage` has no price field and holds extension embedding and image usage
  ([schema](../../../packages/kernel/src/db/kernel-schema.ts#L1761)). Conversation usage is
  stored separately in `usage` events. The admin overview joins the two sources and estimates
  cost with current rates and currency
  ([usage service](../../../packages/kernel/src/admin/usage.service.ts#L248),
  [queries](../../../packages/kernel/src/admin/usage.service.ts#L281)).
  The trajectory service also loads current prices
  ([trajectory service](../../../packages/kernel/src/evals/trajectory.service.ts#L298)).
- The [single model entry](../../../packages/kernel/src/runtime/providers.ts#L238) from #1182
  covers chat, embed and image dispatch, including callers through
  [ModelPurposesService](../../../packages/kernel/src/models/purposes.ts#L329). The current
  defaults are zero for
  [steps](../../../packages/kernel/src/config/schema.ts#L1034) and
  [sub-agent tokens](../../../packages/kernel/src/config/schema.ts#L1680).
  The [run lease](../../../packages/kernel/src/runtime/quota.ts#L64) admits by org.
- [Org deletion](../../../packages/kernel/src/orgs/orgs.service.ts#L267) and
  [conversation deletion](../../../packages/kernel/src/conversations/conversations.service.ts#L1140)
  tombstone the rows. [Org storage purge](../../../packages/kernel/src/storage/purge.ts#L34),
  [file/blob collection](../../../packages/kernel/src/files/blob-sweep.job.ts#L97), inbox expiry and
  [automation event expiry](../../../packages/kernel/src/automations/events/sweep.job.ts#L117)
  already provide targeted retention. Account hard deletion is confined to
  [unfinished external sign-up](../../../packages/kernel/src/identity/external.ts#L183).
- [Tracing bootstrap](../../../apps/capybara/src/tracing.ts#L52) configures traces and defaults
  the metrics exporter to off. The [named throttlers](../../../packages/kernel/src/infra/throttler/named-throttlers.ts#L78)
  protect individual surfaces. Conversation and run creation have no default principal quota.

## 1. Immutable prices for recorded usage

Keep the two existing usage sources. Add the same versioned snapshot to each `model_usage` row
and to each conversation `usage` row in a dedicated event column. The snapshot contains the
currency, input and output rates, optional generic cache read/write rates, the per-TTL cache write
map and a status (`priced`, `unpriced`, or `historical_unknown`). Prices are decimal per million
tokens. Preserve the existing cache fallback and validation rules. Preserve zero as a valid
rate. Image counts remain a separate quantity. Today's pricing schema covers the token part of
image usage, so a token cost must not be presented as a price per image.

Capture the rate and currency from one PostgreSQL statement in the usage write transaction.
Use database insert triggers on the existing writers' tables for this first PR so older replicas
also capture a snapshot during overlap. Limit the event trigger to `type = 'usage'`. A replay
import that copies recorded usage carries its original snapshot or explicitly marks it unknown.
Tag copied usage as a replay seed. It is visible in the replay trajectory and excluded from
deployment billing totals. An idem-key conflict preserves the original snapshot. Use an ordinary invoker function, the
proper schema search path and no new elevated database role. The triggers stay the write-time
default after overlap, including when a new metered call passes an already bound quote (§2).
They fill absent snapshots and preserve explicitly supplied ones. A later price edit,
replacement, currency change or delete changes future quotes only.

One SQL migration converts all preexisting usage shapes to `historical_unknown`. Historical
rates and currencies cannot be reconstructed from the current price table. Use compact,
constant metadata defaults where safe. Drop the insert defaults in the same migration so an
omitted snapshot reaches the trigger as missing while an explicit unknown snapshot survives.
Verify migration lock/WAL impact before shipping.
The event migration changes only usage metadata and preserves sequence, payload, idempotency and
model-visible history. Existing rows whose model identity or token payload is incomplete remain
readable, with the existing safe token parsing and a missing cost. A usage row created with no
current rate is `unpriced` permanently. Reports expose unknown coverage alongside the known
subtotal. Aggregate and format by snapshot currency, keeping independent subtotals across a
currency change, with no FX conversion. Sum the same buckets in admin trends, org totals and
trajectory details. An empty interval is distinguishable from recorded usage with unknown cost.
Keep reporting queries bounded by the existing time ranges and scope.

Apply this to persisted usage in admin usage/overview, trajectory details and any actual eval
usage view. Inspect eval consumers for preview versus recorded usage. A preflight estimate and
the live model price table still quote current rates and label the result as an estimate. Retain
the `usage.report` event/job identities and SDK payload contract. Read pricing metadata through an
internal projection, so the chat stream, log replay and hook inputs keep their existing shapes.

## 2. Model budgets and concurrency

Add optional UTC-calendar-month token and spend budgets, each enforced independently where
configured. Spend limits name their currency. A super admin sets platform defaults and ceilings,
and org admins can set lower org totals, lower default member limits, or lower member-specific
limits through existing deployment, org settings and member surfaces. An unset override
inherits. A human session with the existing management permission authorizes widening under the
same transactional recheck as other policy writes. Price catalog writes and spend policies must
validate currency alignment. If prices switch currency during a period, refuse spend-controlled
calls until the super admin configures matching limits and the next UTC period starts. Preserve
the old currency's settled totals. Show the effective limits and enforcement time to operators.
Token-only policy can enforce calls with no price.

Proposed platform defaults are 50 ordinary model steps before the existing terminal wrap-up
and 5 million metered tokens for a root run and its descendants combined. The wrap-up also
needs token admission. Keep the existing explicitly configured zero convention for an
unlimited platform value and the tighter existing sub-agent-only limits. Reuse the root run
identity across child runs and reclaims. Charge user, automation and eval calls to the durable
initiator derived from the persisted run, conversation, eval or scheduled work row. For
person-bound extension tools, derive attribution from the trusted invocation context.
Org-only extension or system work charges the org and, when correlated, the root run.
Never trust an extension-supplied member ID. Member spend counters are keyed by org and account,
so removing and re-adding a member cannot reset the period.

At the common provider invocation boundary, keep the existing request policy hook and run
admission after it allows. Place the guard inside the dispatch wrapper so retries, fallbacks,
judge/summarization, titles, suggestions, image calls and each embedding batch cannot bypass
it. A recorded provider used for log replay incurs no live reservation. An eval that calls a
live provider does. Derive token bounds from the final request, provider capabilities and a
provider-honored output cap, using the advertised fixed maximum when it is guaranteed.
Verify default-limit admission with the official provider contracts and the normal text,
media and tool workflows before turning on per-run enforcement. A provider/model combination without a reliable bound for a
configured limit is refused with instructions to configure an eligible model. Spend reservations
use the worst applicable input/cache rates and allowed output at an eligible price. Refuse a
spend-controlled call with unknown pricing or billable dimensions the token catalog cannot
quote. Freeze its quote on admission and write that quote with the observed usage even if
the administrator edits prices while the call is running. When separately metered embedding
batches can have different quotes, store the per-batch usage and quotes in the logical
usage row snapshot and preserve the existing `usage.report` delivery identity and totals.
Settle each batch before starting the next. Retain each settled batch until the logical usage
row is finalized, so recovery can record partial usage after a crash. A live step preview or
failed attempt with known usage and no ordinary usage record writes a standalone usage row
with a stable attempt identity. A uniquely constrained linkage from settled attempts to an
ordinary or standalone usage record prevents both records from claiming the same attempt.
Recorded usage reports read the snapshots of those usage rows and events. The reservation
ledger supplies admission and the separate ambiguous-charge display.

Use PostgreSQL for balance and outstanding reservations. Under org scope in one short
transaction, lock applicable org, member and root balance rows in that order, admit against
settled plus reserved amounts, and create a reservation keyed to a physical provider attempt.
Use integer tokens and fixed-precision money with conservative rounding for admission.
Do the provider I/O outside the transaction. Settle at actual validated usage, release proven
unused capacity and retain the full reservation as a conservative charge for an ambiguous
timeout or crash. Keep ambiguous charges visible separately from reported usage and replace a
charge only with authenticated late usage for the same attempt. A bounded worker reconciles
stale reservations idempotently after the dispatch deadline. The usage write and reservation
settlement share a transaction, including on partial successes. A distinct attempt must reserve
again. A single live issuer owns each reservation and a reclaimed run never sends an existing
reservation again. Use the booking period across a month boundary. A provider reporting above
its bound is charged at actual usage, recorded as an overage signal, and can close further
admission immediately. Kernel admission bounds reserved demand. Provider-side enforcement
determines how closely actual spend follows that bound.

Fail closed before supplier I/O on insufficient budget, unresolved metering, or an unavailable
ledger. Give the model an actionable English reason and return a stable code and safe details
(`scope`, constraint and reset time where applicable) to an en/zh message. The run can stop or
return work already done. Budget errors are terminal for the step and never trigger retries,
fallbacks, or an extra wrap-up call. Keep model-visible state in the append-only log and record
any new model-visible guidance through the existing `DriftReason` mechanism. Use an independently
retained balance for the active accounting period so content retention or deletion cannot refund
usage. At rollout, observe reservations before enforcing, verify every model-serving replica is
ready, and activate monthly budgets at the next UTC boundary. Activate per-run token admission
for newly created roots after fleet readiness. Existing roots finish under the conditions they began
with, subject to the existing claim and stop fences. Keep provider-side checks in shadow until
the whole model-serving fleet can enforce the same policy.

Cap one member's active run slots at half the effective org slots, rounded up with a minimum
of one. Take the member and org leases atomically in Redis under one org hash slot. Attribute
each child that occupies an org slot to its persisted root's trigger account. Keep the
existing sub-agent limits and release both leases on durable parent suspension, so a child
can run with a one-slot quota and the parent can reacquire to resume. Anonymous system runs,
where supported, count against the org. Preserve the separate eval queue allowance. Any eval
execution that also consumes an ordinary org run slot follows the member rule for that slot.
Renew and release both quotas by `runId/executionId`, so a stale worker cannot remove a new
holder. A run denied a slot follows the current quota deferral path. Measure whether a saturated
member blocks other members from reaching the worker. During deployment, preserve the existing
org lease key and membership representation. For Redis Cluster, tag member keys with the exact
org key so both keys share a slot. Enable the cap after old workers drain and their original
leases clear. Derive attribution without changing the queue payload.

## 3. Retention and erasure

Proposed defaults are 365 days of inactivity for conversations and 365 days of age for org
audit and usage detail, with a 30-day product recovery hold after a conversation is
soft-deleted. The recovery hold is for retained data and introduces no restore route. The
device-service restore/notice window is a separate deadline. Recheck both the recovery hold and
completion of notice delivery (acknowledged or expired according to its existing contract)
before dropping the parent. Org settings can shorten or extend conversation and audit retention
within platform bounds. A null override inherits. Shortening takes effect on future sweeps with
a confirmation that explains the effect and audits the change. Expire inactive root trees using
the existing deletion path, so stops, queue clearing, share revocation and device notices are
owed in the deleting transaction. Exclude active and waiting-for-person runs. Use the most
recent activity across the root tree, never delete isolated old events of a live conversation,
and serialize expiration eligibility with new writes on the existing conversation admission
fence. For audit use the UTC `at` cutoff and stable primary-key batches. Platform audit is
under separate deployment retention. Usage detail survives independently for non-conversation
calls, within its retention period. Conversation usage detail drops with its tree. Show the
coverage period of usage and run reports. Active-period spend and token balances survive each
path.

Keep durable deletion requests or cursor rows for conversation purge, org purge and account
erasure. Explicit conversation/org deletion and account-erasure acceptance owe their first
maintenance jobs with `OutboxService.add` in the originating transaction. A worker-only
`@LockedCron` discovers eligible existing tombstones, inactive roots and audit rows, and
owes bounded work through the same outbox. Each job carries only its persisted work ID.
Resolve the owner in a marked `asPlatform(reason)` lookup and then run tenant work under that
org scope at the worker entry. Claim bounded ordered chunks with row locks / `SKIP LOCKED`, save
progress and owe the next deterministic hyphen-delimited BullMQ job in the same transaction.
External removals use committed intent and retry outside transactions. A locked recovery pass
reconciles stale claims or exhausted deliveries from their durable rows. Failed or blocked
requests stay visible to authorized operators. A replayed or already finalized job is a no-op.
Each destructive phase checks the current state and admission fences again.

- **Conversation.** Lock/fence the deleted root and verify terminal runs, device notice
  obligations and usage-report deliveries. Bulk-delete events in bounded batches keyed by
  conversation ID and sequence, then remove dependent rows and finally the conversation.
  FKs cover small bounded dependents. Explicitly remove blocking approval/grant references
  and other non-cascading dependents. Keep reusable personal files. Revoke existing shares
  and release snapshot/attachment references through the file and blob collection paths.
- **Org.** Build on the existing org tombstone/admission fence, cleanup hooks and
  `storage/purge.ts` claim/finish model. Drain running work, lifecycle and cleanup obligations
  (including plugin-owned data for installed plugins) before finalizing. Reuse existing org
  deletion rules for shared catalog items. Delete per-org DB rows by dependency order, including
  audit rows and dead outbox data lacking an org FK. Mark owned files deleted, release their
  references and wait for the blob sweep, then use the existing org prefix purge for
  remaining objects. Persist completion before removing the org row, after the configured
  storage retention deadline and the longest required recovery hold. Externally retained
  plugin data needs verified extension cleanup or an operator-visible blocker. A failed usage
  or lifecycle delivery needs explicit disposition before deleting its source. Avoid
  wholesale cascades over unbounded content.
- **Account.** A super admin accepts and tracks an erasure request in the accounts surface.
  Require a human session and the existing super-admin authorization lock. Reject the last
  active super admin and an account that is still the last active owner of a surviving org.
  In the request transaction disable the account, revoke credentials through existing
  services, fence reactivation and owe the worker. Process each affected org independently
  under its scope. Purge personal conversations, attachments, uploads, avatars, shares,
  personal devices, and private work. Transfer shared artifacts to a live authorized owner
  or surface a blocker. Redact account IDs and embedded personal fields from audit metadata
  that must remain. Dispose of other structured personal references and account identities
  before deleting the account row. Strip member attribution from closed accounting rows
  after reservations settle while preserving the org totals for the active period. Use file/blob cleanup instead of directly deleting
  referenced bytes. Keep an access-restricted request status with an opaque operation ID and
  bounded retention. Expose outstanding external cleanup and content held by other users
  (such as quotes) as explicit scope boundaries. Account success covers the account's
  kernel-managed data, including structured references, after the dependency inventory and
  cleanup checks pass.

The implementation must inventory foreign keys and non-FK ownership before enabling the
destructive workers. Include conversations, eval fixtures, search/library indexes, audit detail,
deployment records, plugin-owned and org storage, secrets, queued work and external references.
Retain the existing org-storage scheduler during overlap. During implementation add a
scoped blob-sweep entry for a fenced deleted org, since the periodic sweep only enumerates
live orgs. Reuse the reference and claim checks with an erasure-authorized file cutoff. After
old workers drain, the replacement storage scheduler waits for the purge prerequisites
before claiming the prefix. A prefix already purged by a previous replica is a completed
storage phase if verification confirms the prefix is empty. Turn on the new destructive paths
only after all prior workers and API roles drain and the replacement prerequisites are enabled.
The SQL changes and bounded discovery can ship with the destructive gate off.

**Tenancy sequencing.** Resolve the conversation org via the parent, then delete children
using a parent-scoped predicate and their existing key. Before #1195 phase 4b the event table
has no org column. During expansion nullable rows still have verified parents. Keep the same
path through backfill and the composite FK. Once event policies enforce, the predicate stays
valid and the org scope also admits the row directly. A deleted parent's event batch and
#1195's backfill can both use short transactions and re-check candidate rows. The backfill
ignores rows concurrently purged and never recreates them. The parent is present until all work
that needs it finishes. #1195 owns the event org column, backfill, policy and constraint changes.
The operations baseline owns purge indexes and uses the existing event key. Neither migration
depends on the other's number or merge order. Run a fixture before expansion, with mixed
nullable/present org IDs, and with RLS active on the final schema. Keep the #1185 unscoped
query assertion active and shrink its exceptions.

## 4. Metrics and HTTP admission

Use a kernel OpenTelemetry meter and the existing CLI SDK lifecycle. Enable OTLP metrics via
standard OpenTelemetry settings and keep the no-exporter path safe for embedded/test kernels.
Export counters for run starts/terminal outcomes, model input/output/cache tokens and HTTP
throttle outcomes, plus a model provider-attempt duration histogram in seconds. Count runs at
persisted transitions and attempts at the common provider boundary. Export depth by registered
kernel queue and bounded state, plus outbox oldest due age in seconds and dead row count.
Use the outbox next-attempt and scheduled times so deferred work does not inflate due lag.
Sample shared queue/PG gauges through the worker schedule under a replica lock with short
timeouts. Export current samples with a bounded freshness window. Dashboards take the fresh
maximum for shared gauges across replicas and sum process counters. Absent or failed samples
are distinguishable from a successful empty sample. All labels are bounded (queue, state,
model purpose/kind, token class, outcome). Never label with org/account/run IDs, model strings,
paths or payload content. Use the collector for health and metrics, without a new HTTP route.

Default to 600 requests per minute per authenticated principal across all `/api` Nest routes
and 600 per client IP for anonymous public API requests. Make the numbers platform-only
because keys span orgs. Count Web sessions and personal access tokens together by account
ID. Count service tokens by their persisted org/token identity and public callers by Fastify
`request.ip` with the existing trusted proxy setting. Apply the default after authentication
has resolved a principal and before business handlers. Keep credential and route-specific
limits as additional checks, including the existing fail-closed credential paths. Reuse the
named throttler and Redis storage. A rejection sends `429 rate_limited` with `Retry-After`;
Redis failure follows the existing generic route-throttle fail-open behavior, with a metric
and a warning. An SSE or WebSocket handshake counts once where served through the API guard.
Native gateway routes, plugin dispatch and health endpoints retain their existing controls.

## AGENTS.md rules touched

- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
- **Model providers**, “recorded in `model_usage`” and “delivered by `usage.report`” gain the
  write-time price snapshot and shared pre-dispatch admission rules. Update the clause in the
  corresponding implementation PRs.
- **Runtime and replay**, “the conversation event log is the single source of truth” gains an
  explicit distinction between recorded usage/pricing and model-visible history. “New
  model-visible input needs a `DriftReason`” still applies to budget guidance. The retention PR
  documents that eligible tombstoned trees lose replayability once purged.
- **Config**, “deployment fields are org-overridable by default” applies to budgets and retention
  within platform ceilings. Principal throttling and exporter wiring are platform-only.
- **Multi-replica discipline**, the clauses on org scope, deterministic queue IDs, worker-only
  consumers, transactional outbox and persistent state apply to reservations and purge work.
- **Migrations**, “applied files are immutable” and new org tables shipping dark `org_scope`
  policies apply to usage metadata, balance/reservation tables and tenant deletion work.
  Allocate the next free number at merge and test every old stored shape converted.
- **Platform tool**, “add a route = a Platform operation built from the route's exported schemas”
  applies to every new route. Human-sensitive writes use the same service and policy checks
  with a web handoff where required. Keep `platform-parity.test.ts` in each affected PR.
- **Web UI** and **Language** apply to Usage, org settings, members and account recovery/erasure
  controls. Use design templates, TanStack Query reads/writes and en/zh i18n. Keep
  model-facing error messages in English.
- **Tests**, dual-replica coverage belongs to the container project and new tests join the
  checked-in lists. A new check is proven red and documented before its gate lands.
