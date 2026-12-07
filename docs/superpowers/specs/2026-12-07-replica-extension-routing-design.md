# Replica-local isolation degradation

Issue #1609. A replica with an unavailable isolation supervisor refuses to
load affected extensions. Other replicas can continue to serve those extensions.
Organization admission is deployment-wide, so a request reaching the degraded
replica can still encounter a missing local implementation. The kernel currently
supports isolation for the trigger-source extension point. This design adds
operator visibility, gives durable trigger dispatch a bounded chance to run on
a serving worker, and identifies replica-local isolation failures at synchronous
entry points.

## Options

| Option | Cost and behavior |
| --- | --- |
| Claim only on a worker serving the revision | A worker could leave unsuitable jobs untouched. The shared BullMQ maintenance queue has no per-job claim predicate. This would require a separate claim mechanism or queue partitioning and a way to maintain it across rollouts and worker loss. |
| Delay the existing job after an unsuitable claim | Reuses the queue, lock token, job identity and outbox. A subsequent claim can land on any worker, including the same degraded one. A finite deadline bounds the wait, and no extension code runs during unsuitable claims. |
| Drain a replica through readiness | Can help HTTP clients if a whole replica is drained. A single readiness bit would remove healthy traffic as well, and would leave background job claims unchanged. |
| Forward calls to a serving peer | Could cover synchronous calls. It requires an internal trust boundary and protocols for discovery, caller context, authentication, streaming, cancellation and version skew. |

Use delayed requeue for durable trigger dispatch. Keep synchronous requests
on the receiving replica and preserve their unavailable response. Keep replica
readiness unchanged.

## Replica status and placement reporting

Use `extension_replica_status` as the per-extension, per-process status record.
Reuse the existing process-incarnation ID and the shared `freshReplica`
predicate. Record replica-local isolation refusal as the stable
`isolation_unavailable` reason, including when placement reconciliation skips
activation. Publish serving identity only for the revision the replica actually
activated. A failed status write follows the existing reconciliation repair path.
The placement report continues to report the extension's actual placement and
the replica's isolation health.

In the existing super-admin extension status and isolation/placement views,
show which fresh replica reports are degraded, their reason, and whether any
fresh replica reports serving the extension. Join status and placement using
the same replica incarnation. Count a genuinely serving previous revision
during rollout and show its serving identity separately from the desired
revision. An explicit “No replica is serving this extension” applies if fresh
reports exist but none is serving. If no reports are fresh, show that serving
could not be confirmed. These summaries describe observed state. Dispatch still
requires local registration and current authority.

Expose a stable reason and allowlisted diagnostic labels through the existing
super-admin API and pages. Keep supervisor output, commands, paths, endpoints,
credentials and other raw probe details out of the response and new logs. Use
the configured display label or a safe identifier with no host or network
details. Keep these diagnostics out of org-scoped APIs, plugin responses and
model-visible errors.

## Durable trigger dispatch

Keep the existing dispatch subject `(org, plugin, event type)` and the desired
revision selected by the host's current deployment state. Trigger events are
already committed with their deterministic job in the transactional outbox.
They do not pin the emitting revision. At dispatch, preserve the existing
rolling-upgrade behavior for an older local revision the host still admits.
Resolve the selected or locally serving revision through kernel-owned identities
and use its exact SHA-512 and version when checking its grant. A version
string and a deployment-wide “serving” bit are insufficient. If the desired
revision changes while a job is delayed, evaluate it under current admission
at the next claim; dispatch may execute on an admitted locally serving revision
as it does today. This adds no durable event fields and does not change trigger
event compatibility across an upgrade.

For an active `trigger-dispatch` job:

1. Read the pending event in its job org scope. Preserve the checks for depth,
   source settings and current org/grant authorization, including denial or
   revocation while waiting. Resolve the local trigger-source registration and
   its exact revision. A local source that passes the existing checks proceeds
   through the existing source, visibility, acceptance and delivery paths.
2. If no eligible local source exists and the host can positively attribute
   the absence to this incarnation's isolation refusal for an otherwise
   admitted exact revision that supplies the trigger source, return a delay
   decision before invoking extension code or recording any delivery. Use the
   host's current local refusal and approval inputs; a stale remote report
   alone cannot cause a delay. Other absence reasons retain their existing
   terminal or retry behavior. If all replicas are degraded, the same delay
   permits recovery before expiry.
3. For an isolation delay, move the **same** active BullMQ job to delayed using
   its current lock token and throw `DelayedError` from the maintenance
   processor. The delay is a short interval with jitter, capped at the
   event's deadline. Propose a two-minute budget from the database
   `trigger_events.created_at` timestamp and a 2–5 s delay. Once the job
   has entered this wait, a claim at or past the deadline settles the event
   as `undelivered` if it is still pending, even if a source has just recovered.
   Keep an explicit wait marker in the existing BullMQ job data, persisted
   before moving the job. A first unsuitable claim at or past the deadline
   settles immediately. The marker confers no authority and never extends the
   deadline.
4. The delayed transition changes neither the job ID nor `attemptsMade`.
   Each claim can increment BullMQ's `attemptsStarted`; verify the maintenance
   worker configuration allows the bounded wait. Genuine source execution
   failures use the existing retry policy. A failed queue transition or lost
   lock follows existing queue failure handling. With no workers the job stays
   durable, and a later claim enforces the deadline. Keep the existing event
   idempotency and terminal writes, including the pending-state guard, so
   duplicate claims cannot duplicate delivery or overwrite a settled result.

Peer health is informational. A worker claims work only from the existing
shared queue, and executes only its own verified local registration. Delayed
claims can repeatedly land on a degraded worker. The deadline limits this
case and the degraded status gives the operator a cause to investigate.

## Synchronous entry points

Keep the existing response codes, tool error category and provider refusal
behavior for the HTTP, tool and provider entry points. For an identified
extension denied because this replica cannot provide isolation, use a short
message such as “This plugin is unavailable on this replica because its
isolation supervisor is unavailable.” Preserve the existing disclosure rules
for unknown or unauthorized plugins and provider-selection results. The
kernel logs the stable reason, safe replica identifier, entry point and
request or run correlation ID when available. Reuse existing log boundaries
and avoid flooding logs during an outage. Approval failures, a disabled
organization and an unknown implementation keep their current meanings.
An interrupted synchronous call is never replayed across replicas.

## Non-goals

- Defer peer discovery, credentials and transport, forwarding, stream relay
  and cross-replica cancellation to the phase-three multiplexer. Reassess the
  design when synchronous tools or streaming providers can run isolated, or
  when a latency-sensitive isolated HTTP surface needs transparent failover.
- Whole-replica readiness drain, per-plugin queues or worker discovery, and
  redistribution of arbitrary maintenance work are out of scope.
- Keep extension SDK contracts, isolation eligibility, review and grant
  semantics, and the organization admission rules unchanged.

## AGENTS.md rules touched

- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
- Preserve org RLS at job entry, exact revision grants, grant freshness and
  fail-closed placement. Operator diagnostics remain super-admin only.
- Preserve transactional event/outbox writes, deterministic jobs and
  idempotent delivery. Queue delays use the active lock and persisted job
  state. No process-local scheduling or fixed waits in tests.
- Use existing Nest, HTTP schemas, design components, Web query freshness and
  en/zh i18n. Keep model-facing messages in English.
- Cover the multi-replica case in the container project. Keep port ownership
  and test classification in line with the existing dual-replica fixtures.
