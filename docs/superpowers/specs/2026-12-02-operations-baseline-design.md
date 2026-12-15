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

Store the same versioned price snapshot in a column on `model_usage` and in the optional
`priceSnapshot` field of a conversation `usage` event payload. A snapshot records the currency,
input and output rates, optional generic cache read/write rates, the per-TTL cache write map and
a status (`priced`, `unpriced`, or `historical_unknown`). Prices are stored as exact PostgreSQL decimal strings per million tokens.
Preserve the existing cache fallback and validation rules, including zero as a valid rate.
Report image counts separately from the cost of their tokens.

The application captures the rate and currency together in the usage write transaction and
persists the snapshot with the usage. An idem-key conflict preserves the original snapshot.
A replay import carries the original snapshot. Copied usage keeps its original run ID and
remains visible in the replay trajectory. Deployment billing includes eval usage only when
the run belongs to that eval conversation. A later price edit, replacement, currency change or deletion
affects future usage writes only.

The SQL migration only adds the nullable snapshot column to `model_usage`. Existing rows
have a null snapshot and existing conversation event payloads stay byte-for-byte unchanged.
During a rolling deployment, writes by old replicas also lack snapshots. Readers treat a null
column or an absent payload field as `historical_unknown`. A new write without a configured
rate records `unpriced`. Keep existing safe token parsing for incomplete records.

Reports show token counts separately for unpriced usage and historical usage without
snapshots, alongside the known subtotal. Zero-token records add no unknown tokens.
Cost calculation and aggregation use exact fixed-point micro-units and expose exact decimal
amounts. The admin and trajectory views round only when formatting. Aggregate and format by
snapshot currency, using independent subtotals across a currency change and no FX
conversion. Use the same buckets for admin trends, org totals and trajectory details.
Distinguish an empty interval from recorded usage with unknown cost. Keep queries bounded by
the existing time ranges and scope.

Apply this to persisted usage in admin usage/overview, trajectory details and any actual eval
usage view. Inspect eval consumers for preview versus recorded usage. A preflight estimate and
the live model price table still quote current rates and label the result as an estimate. Retain
the `usage.report` event/job identities and SDK payload contract. Read pricing metadata through an
internal projection, so the chat stream, log replay and hook inputs keep their existing shapes.

**Replica cutover.** Drain public requests and existing conversation streams from old API
replicas before starting upgraded writers. Earlier API versions return stored event payloads
verbatim. Upgraded API replicas project pricing metadata out of public events, and serve the
new report response shape. Old workers can overlap with upgraded replicas. Their usage writes
remain readable as historical unknown.

## 2. Opt-in model budgets and member concurrency

`runtime.maxSteps` and existing per-run token limits default to 0 (unlimited). As in Claude,
the agent loop ends naturally when the model stops calling tools. The person can stop a run,
and compaction manages growing context. Existing explicit run limits and their behavior
remain available.

Monthly token and spend budgets are independent opt-in cost controls. Without an effective
budget, dispatch follows the existing path without reading period totals. A super admin can
set platform defaults or ceilings. An org admin can set org-wide and per-member monthly limits
within those ceilings, including one default for members and individual overrides. An unset
override inherits. Where both an org and a member limit apply, both are enforced. Use existing
deployment, org settings and member surfaces, with the current management permissions and
transactional authorization rechecks. Show effective policy and usage coverage in the UI.

Before each live model step, after the existing policy hook allows it, compare the settled
org and applicable member totals to their configured limits at the single model entry.
Apply the same check before live retries, fallbacks and auxiliary model calls, including
embedding batches. Recorded replay bypasses admission. Attribute usage to the durable
initiator from the persisted run, conversation, eval or scheduled work row. For person-bound
extension tools use the trusted invocation context. Org-only extension and system work counts
against the org. Key member totals by org and account so removing and re-adding a membership
cannot reset them.

Use PostgreSQL monthly counters keyed by UTC period and org or member. The org counter
has 16 shards per pricing bucket. Usage appends hash the conversation id. Other writes
hash the model usage row id or, for direct evals settled on the eval run, the eval run id.
Admission sums the org shards, and member counters keep the account key. Increment them in
the same transaction as each new settled usage record, using the existing write's
idempotency boundary so retries and copied replay seeds cannot double-count. Use the usage
record's timestamp for period assignment. Store integer tokens and fixed-precision spend per
snapshot currency. Priced usage contributes to its currency bucket, while unknown prices
and unpriced usage still contribute tokens. Surface incomplete spend coverage. A mismatch
between the active pricing currency and an applicable spend budget refuses that call until
the configuration is corrected. Editing a spend budget never relabels prior usage. Maintain
the counters independently of content retention so purge cannot reset an active period.

A call is refused at or above an applicable limit or when the configured budget cannot be
checked. Return an actionable English error for the model and a stable error code and safe
details (scope, constraint and reset time where applicable) for en/zh person-facing text.
Refusals are terminal for the step. Keep any new model-visible guidance in the append-only
log with a `DriftReason`. Overshoot is bounded by the usage of calls already admitted when
the settled total reaches its limit, including calls whose usage has yet to commit. The
embedding broker still writes one usage record per extension invocation, so answered batches
accumulate in that invocation until its write commits. Each later batch still checks the latest
committed totals. There is no fixed token or dollar bound per call. Once the threshold is visible,
the next admission check refuses the call.

Start counters with usage writes from upgraded replicas. Configure budgets after all
model-serving replicas have upgraded and report the coverage start for the first partial
month. Admission caches platform and org policy in shared Redis for up to 30 seconds.
Platform, org and member budget writes evict the applicable policy after commit. A warmed
unconfigured check needs no counter or settings query. Settings views tolerate malformed
stored platform policy so an administrator can repair it. Admission refuses when the
policy cannot be parsed. A currency correction applies within the same UTC period.

The optional member concurrency setting defaults to no member cap. When enabled, use the
lower of the configured member cap and the effective org slots. Take the member and org
leases atomically in Redis under one org hash slot. Attribute each child that occupies an
org slot to its persisted root's trigger account. Keep the existing sub-agent limits and
release both leases on durable parent suspension, so a child can run with a one-slot quota
and the parent can reacquire to resume. Anonymous system runs count against the org.
Preserve the separate eval queue allowance. An eval that consumes an ordinary org run slot
also follows the member rule for that slot. Renew and release by `runId/executionId`. Admission
defers a run when either quota is full. Measure whether saturated members block other
members from reaching the worker. During deployment, preserve the existing org key and lease
representation. Tag member keys with the exact org key so both keys share a Redis Cluster
slot. Configure the member cap after the old workers drain and their leases clear. Resolve
attribution from persisted data using the existing queue payload.

## 3. Retention and erasure

After the recovery hold, terminal org erasure may transfer exact cloud-device obligations to
deployment cleanup. Keep account-only cleanup in org scope. Preserve the original authenticated
route and credential version. No further create or resume is authorized. Require verified stop,
exclusive ownership and a separate deletion capability to remove the filesystem. Abandon after
seven days or 20 consecutive failures, whichever comes first. Unresolved org-credential creates
are abandoned at terminal handoff. Deployment-owned credentials permit bounded read-only lookup.
An abandoned resource may retain data and incur charges. Display the count before confirmation.
Ordinary telemetry is count-only. The super-admin audit view is a narrow exception for unresolved
candidates, visible for 720 hours. See [cloud cleanup and role checks](../../deploy/README.md#org-purge-and-account-erasure).

Automatic retention is off by default. Conversation expiry, audit age and standalone usage
detail age are optional retention periods set at the platform or org layer within platform
bounds. An unset org override inherits the platform policy. With no effective policy, the
corresponding age-based sweep leaves the data alone. A shortening applies on future sweeps
after an audited confirmation that explains the effect.

Explicit root conversation and org deletion still owe purge, and account erasure still owes
its cleanup. A deleted child stays with its root until the root is purged or expires, preserving
the parent run's sub-agent dispatches. Keep the 30-day product recovery hold for a soft-deleted
conversation. Recheck this hold and the separate device notice obligation (acknowledged or expired under its
existing device-service restore contract) before dropping the parent. The hold introduces
no restore route.

Where conversation expiry is configured, use the most recent activity across the root tree.
Exclude active and waiting-for-person runs. Serialize eligibility with new writes under
the existing admission fence, then use the ordinary deletion path to owe stops, queue
clearing, share revocation and device notices. Conversation usage detail remains in the
event log until the tree is purged. Sweep audit and standalone usage detail in stable
primary-key batches using their UTC timestamps and effective retention periods. Keep
standalone usage needed by outstanding report deliveries until those obligations settle.
Deployment-wide audit retention is a separate platform setting and is also off by default.
Show usage and run report coverage. Preserve settled budget counters for surviving orgs
through retention and conversation purge.

Keep durable deletion requests or cursor rows for conversation purge, org purge and account
erasure. Explicit conversation/org deletion and account-erasure acceptance owe their first
maintenance jobs with `OutboxService.add` in the originating transaction. A worker-only
`@LockedCron` discovers eligible tombstones and, where configured, inactive roots and
expired audit or standalone usage records. It owes bounded work through the same outbox. Each job carries only its persisted work ID.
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
  and other non-cascading dependents. Keep reusable personal files and shared agent skill-change
  requests by clearing their conversation provenance in batches. Revoke existing shares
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
  before deleting the account row. Remove the member's usage counters and preserve the
  surviving org's settled totals. Use file/blob cleanup to release referenced bytes. Keep
  an access-restricted request status with an opaque operation ID and bounded retention.
  Report mentions in other people's append-only conversation events as a scope boundary.
  Detect those mentions with a bounded, resumable pass outside the account lock. The receipt
  records only the boundary. Later mentions can still be added to other people's conversations.
  Account success covers the account's kernel-managed data, including typed personal references.
  Finalization checks typed references in a serializable transaction before deleting the account.
  PostgreSQL checks foreign-key changes made since the transaction's snapshot when it deletes the
  account. External cleanup or catalog ownership evidence can be recorded for the current blocker
  by a super admin in a human session. The kernel audits the evidence and rechecks the request.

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
Org purge and account erasure also require `retention.erasureEnabled`, a separate default-off
gate. The existing conversation retention setting alone cannot opt a deployment into erasure.
The [deletion map](../plans/2026-12-03-erasure-deletion-map.md) records the reviewed selectors
and external disposition boundaries.
The SQL changes and bounded discovery can ship with the destructive gate off. For conversation
purge and age-based sweeps, this gate is `retention.destructiveEnabled`, which defaults to false.
After older API and worker replicas drain, enable it on model-serving replicas as well as purge
workers. The setting also enables durable usage delivery obligations at the producer. Upgraded
reporters clear them when delivery settles. An operator can explicitly abandon an irrecoverable
report, recording the decision in audit before the source becomes eligible for retention.
The [deployment runbook](../../deploy/README.md#disposing-of-irrecoverable-usage-reports)
defines the queue and outbox checks for this operation. Outbox and queue checks protect
outstanding work written before tracking was enabled. A sweep enrolls earlier root tombstones
independently of age-policy parsing. The super admin health overview shows blocked work IDs
and reasons, excluding ordinary recovery holds.

Conversation purge removes event detail and owned dependents from leaves toward the root. Each
transaction preserves the parent needed by the next batch. The worker waits for outstanding
usage-report delivery in both the transactional outbox and the queue. It keeps attachment rows
until the existing sweep has removed their objects, preserves reusable library files, and lets
reference removal release unshared blobs. Independently saved eval case snapshots and audit
records follow their own lifecycles. Channel mappings and device grants are conversation-scoped.
Credentials and device records have their own lifecycles. Call-scoped sealed copies can be removed
with their conversation. Background task rows stay until their managed launch and cancellation
settle. Run checkpoints and temporary trigger handles are removed.
Fixed-conversation automations are paused and unlinked. Historical automation run metadata is
kept with its purged conversation and run links cleared. Retention coverage records affected
usage and run time ranges so the overview can flag overlapping report windows.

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
  application-written price snapshot and the opt-in settled-usage check at the single model
  entry. Update the clause in the corresponding implementation PRs.
- **Runtime and replay**, “the conversation event log is the single source of truth” gains an
  explicit distinction between recorded usage/pricing and model-visible history. “New
  model-visible input needs a `DriftReason`” still applies to budget guidance. The retention PR
  documents that eligible tombstoned trees lose replayability once purged.
- **Config**, “deployment fields are org-overridable by default” applies to budgets and retention
  within platform ceilings. Both policies are off by default. Document the optional member
  concurrency setting alongside the existing org quota. Principal throttling and exporter
  wiring are platform-only.
- **Multi-replica discipline**, the clauses on org scope, deterministic queue IDs, worker-only
  consumers, transactional outbox and persistent state apply to the settled usage counters,
  optional atomic org/member leases and purge work.
- **Migrations**, “applied files are immutable” and new org tables shipping dark `org_scope`
  policies apply to the new usage counter and tenant deletion tables. The pricing migration
  only adds a nullable `model_usage` column. Application writers add the optional `usage`
  payload metadata on new writes. Allocate the next free migration number at merge and
  test historical and mixed-version reads against the expanded schema.
- **Platform tool**, “add a route = a Platform operation built from the route's exported schemas”
  applies to every new route. Human-sensitive writes use the same service and policy checks
  with a web handoff where required. Keep `platform-parity.test.ts` in each affected PR.
- **Web UI** and **Language** apply to Usage, org settings, members and account recovery/erasure
  controls. Use design templates, TanStack Query reads/writes and en/zh i18n. Keep
  model-facing error messages in English.
- **Tests**, dual-replica coverage belongs to the container project and new tests join the
  checked-in lists. A new check is proven red and documented before its gate lands.
