# Observing local conversations on a connected device

Refs #2410. Proposed transport for [positive evidence](2026-12-28-session-liveness.md).
This proposal has no effect on the running protocol. A power mark still requires the
terminal record. An absent observation means unknown.

## Measurements and constraints

The integrated #2639 checkout and an isolated PostgreSQL / Redis gateway fixture used
the default 30 s device lease and unmodified 20 s heartbeat. Timed from ready, the
first two empty pings arrived at 19,965 and 39,967 ms. Reconnecting the same fixture
after release produced a different connection ID. In 100 local Redis TIME samples the
widest start-to-end estimate from transitClock was 4 ms. This is one loopback sample,
not a bound for production. The clock helper rejects over 5 s of transit and over
100 ms disagreement between elapsed clocks. Device delivery proofs use a 50 ms
disagreement limit. Preserve those checks and never infer a driver's age from wall
clocks on two machines.

To repeat, use the real gateway integration fixture, restore leaseTtlMs to 30000,
open an EnvelopeMachine and subscribe to empty WebSocket ping frames after ready.
Record performance.now() deltas, measure transitClock against redis.time() on the
same fixture, close, wait for the lease to disappear and reconnect with the same
credential. Keep the default ping interval. The negotiated frame cap in this fixture
was 65,536 bytes. See also the 14 cases in host-events-window.test.ts. A fresh sink
receives old unacknowledged service events again. The durable window has 15 normal
slots and a probe. It resends after 5 s. It cannot establish current liveness.

## Negotiation and observation

1. Offer localObservationV1 in DeviceHello.body.features only from protocol 10 devices
   supporting host services. Older hello body readers ignore unknown feature entries.
   Do not extend the strict hello.transport. Only after authenticating a device-local
   hello and accepting both features may a new gateway include localObservationV1=true
   in ready. The current ready schema is strict. Extend its SDK parser first and send
   this bit only to explicit offerers. Neither side sends new frames before agreement.
   Do not infer support from a remembered provider feature. Include device-local's
   exhaustive feature map in SDK consumer checks. Older supervisors and daemons must
   continue to function independently. Never change the meaning of a normal pong,
   delivery proof, service event, ACK, placement, admission or stop.
2. The device watches only processes the supervisor already owns. An opted-in
   running service advertises a fresh incarnation on a private, non-replayed local
   connection tied to its supervised process. Clear it on exit or replacement. No
   launch, scanning, filesystem enumeration or inference from installed CLI versions.
   Use a dedicated process-inherited channel. Never call supervisor.connect, request,
   stream, ensure or revive. The normal connection path can restart a dead service.
   Bind the service generation to the supervisor launch and increment it on replacement.
   Close or loss of this channel retires it even when the process has not exited.
   A callback from an older generation cannot replace or clear a newer generation.
   The initial opt-in and each new connection require a fresh authenticated binding.
3. Once ready and on each regular heartbeat, the holding gateway issues an opaque
   challenge for that connection and incarnation if there is an eligible service.
   Issue one on new service readiness too. Never let UI traffic trigger one. Check
   current lease ownership and record the challenge against server time atomically.
   Keep the lease secret inside the kernel. The device passes the challenge to only
   that already-running service. Neither intermediary can retag a queued observation.
   Before issuance, snapshot the eligible binding IDs and revisions server-side.
   Eligibility requires the exact latest launch and a current device_work_bindings
   row in running status with no pending stop, retirement or invalid grants. The
   stored dispatch outcome alone is insufficient because confirmTree can fail after
   acceptance. Resolve a tree using org, device, instance, placement and tree ID,
   never by bare tree ID. An admission outside this set waits for the next challenge.
   Keep binding IDs and revisions internal. The kernel alone rotates a stable cursor
   over eligible trees. Send only the selected tree IDs already admitted to this
   exact service, split into indexed challenge fragments under the negotiated limit.
   The service samples only the received subset it still owns. A missing fragment
   gives no evidence. Never rotate two independent windows. A sample taken before
   confirmation cannot become current merely because validation finished later.
4. The driver samples its existing in-memory state after receipt. Report only ready,
   owned, non-retiring trees. An active accepted driver turn is running. A driver
   actually waiting for its next input is idle. A blocked request is separate from
   execution. Never infer activity from dispatch, outstanding permission or queued work.
   A challenge permits additional changes with strictly increasing sequence numbers.
   On loss of confidence withdraw the exact tree. On disconnect discard queued reports.
5. Reserve one bounded, replaceable observation buffer per connection, subordinate to
   stops, cancellations and normal replies. Keep only the newest unsent state per tree
   for this challenge. Process batches through a single ordered validation lane per
   connection, including asynchronous PG checks. Never let a later disjoint batch
   advance the sequence ahead of one still being validated. A withdrawal is an
   explicit tree state in the same sequence, retained as a fence until challenge
   expiry. Preserve ordering across challenge rotation by refusing old reports.
   Missing rows never imply idle, death or authorization.

## Authority and expiry

- Issue a 25 s maximum lifetime from the original Redis TIME sample. This leaves 5 s
  after the normal next heartbeat. This is a proposed stale-display ceiling in the
  absence of disconnect detection. Late acceptance and retries cannot reset it.
  On rotation refuse earlier challenges, but allow already accepted rows to retain
  only their own original expiry until replaced. Loss of the exact lease, connection,
  placement or service incarnation invalidates those rows immediately at the server.
- Keep the fencing tuple and ordered sequence in shared Redis under the device's
  current lease. Atomically check ownership, incarnation, challenge, deadline and
  increasing integer sequence before accepting a batch. Reject duplicates, illegal
  enum values, duplicate tree IDs, oversized or malformed frames as a whole. Use
  server-derived identity and a typed, random challenge. Never expose a service
  caller's choice of owner or let it claim another placement. A delayed older batch
  must not reverse a newer withdrawal. TTL all transient records. No renewed state
  from Redis restoration without a live, matching holder and a new challenge.
- Create an observation generation only during authenticated ready for a fresh
  connection. Keep it distinct from the lease. At shutdown entry, invalidate the
  exact generation before waiting for consent writes. Terminate local dispatch
  synchronously and compare-and-retire the shared generation without blocking
  consent or stop handling. Never let late callbacks recreate it or delete a successor.
  Require a positive generation match when issuing, accepting and projecting. Losing
  this key disables observations until a new authenticated connection. A service
  replacement retires its incarnation under the same generation before a successor
  registers. Test a delayed close with the device lease still held.
- A local Redis 7.4.11 ordering experiment reproduced two failure modes. Closing
  before a delayed create leaves nothing to delete and the late create can then
  publish a live generation under the retained lease. A device-wide closed marker
  instead blocks an immediate successor. Use a separate key per lease, with a
  private key suffix derived inside the kernel. During authenticated readiness
  reserve a short-lived pending value exactly once under the current lease. Pending
  has no serving rights. After its acknowledgement, check that this socket still
  holds the lease and is ready before submitting activation. Never retry reservation
  after acknowledgement. Activation must atomically match both the lease and the
  exact pending value, replacing it with the live generation only if still present.
  Replaying both writes after deletion can still recreate the active generation.
  At shutdown replace either matching phase, or an absent key under the same
  lease, with a closed value scoped to this lease. Retain it longer than the
  maximum reservation age (60 s and 5 s respectively in the isolated test).
  Bind both commands to the original Redis time and reject expired or future
  samples. Never reissue either write automatically after an uncertain result.
  Heartbeats can renew only an existing live generation. Key loss requires a new
  connection. Verify these rules on the real client, including offline queues,
  retries, eviction and disconnect during each phase. The isolated Redis exercise
  covers ordered commands, not socket delivery or client retry settings.
- Use the authoritative latest admitted tree and its exact grants from PostgreSQL.
  Require the same running binding ID and revision without retirement or pending
  stop at validation and projection. Recheck accepted delivery, current enrollment,
  org, owner, device, service revision,
  placement, consent revisions, mode, workspace and viewer scope on both write and
  read. Recheck after reading transient evidence. Death, stop ACK, supersession,
  archive and loss of authority dominate every cached positive, including a late
  write after the initial PG check. A positive cannot alter the terminal record.
  Read page-sized batches only. Missing or unavailable evidence degrades to unknown.
- Publish an existing content-free owner hint on material changes. Skip notification
  on pure renewal. Do not make the hint a correctness dependency. On detected loss
  or reconnect invalidate the owner view. A missed invalidation can leave a browser
  showing the prior value only to the original deadline. Expose only state and
  remaining lifetime. Subtract the full client request duration and server processing
  margin. Discard delayed replies after invalidation. Hide stale positives before
  paint on tab resume or offline. Share one visible-list expiry timer, re-read the
  grouped platform view once and preserve drafts, scroll and menus. Apply the same
  expiry to overflow pages. Coalesce due rereads, with at most one expiry-driven
  read in flight and one new read per five seconds per visible view. Hide expired
  marks immediately even when the read is deferred. On wall and monotonic clock
  disagreement or wake, clear positives before showing cached pages. Never poll a row.

## Capacity and go-live gates

With UUID strings for challenge, incarnation and tree, sequence 123456789 and running
state, a compact JSON candidate measured 217, 1,237, 4,501, 8,853 and 17,557 bytes
for 1, 16, 64, 128 and 256 trees. A comparison using the existing base64 service
event envelope measured 393, 1,753, 6,105, 11,905 and 23,513 bytes. The proposed
separate frame must be measured again with its actual envelope. Start with 64 rows
and 8 KiB encoded per frame, bounded by the negotiated cap. At 20 s cadence the
64-row sample is 225 payload bytes per second per connected service, excluding
challenges, transport and changes. For the first isolated implementation cap each
challenge at eight reports, 64 KiB total and 512 row entries including malformed
input, with one validation job active. Keep the challenge itself server-bounded to
512 eligible bindings using fair pagination. Cap outgoing challenge fragments at
eight and 64 KiB total, each within the smaller of 8 KiB and negotiated capacity.
Stop selection at the lower of the outgoing and worst-case reply budgets, advancing
the single cursor past the selected slice. Test 1,024 eligible trees with reverse
driver order and opposite starting offsets. Verify every stable tree is sampled.
A local JSON sizing exercise with two reverse-ordered 512-tree windows proved
that independent selection can miss all 1,024 trees. Returning the intersection of
the server selection with the full local set covered every tree in two rounds using
eight 64-row fragments per round. This does not prove runtime scheduling. At this
load, old marks expire between rounds. Never lengthen the deadline to mask gaps.

Limit early challenges from service churn to one per device per 20 s in addition to
scheduled renewal. On saturation
drop observations and let their state expire without closing a healthy connection.
Apply quotas before parsing untrusted rows. Test these limits under sustained load.
If even one row cannot fit, report nothing. Stop and reply latency must
remain unaffected under saturation.

Before implementation, independently review the wire schema, version negotiation,
server authority and cleanup. Prove receipt-time binding with two real replicas and a
delayed old socket. Inject expiry, clock uncertainty, replay, stale membership, mode
change, concurrent terminal receipt, out-of-order withdrawal, partial reports, Redis
loss and reconnect. Measure CPU, frame counts, database work and list refresh cost
under idle and busy sessions before choosing production limits. Test all six drivers
and keep positive support disabled per driver until readiness and exit are observed.
No change to the separate resume-hint rollout.

## AGENTS.md rules touched

- Maintain SDK-only device dependencies and contractual checks. Update reports and
  changesets with the actual implementation. Keep isolated providers supported.
- Keep durable session authority in scoped PostgreSQL, transient lease state in Redis
  and correctness independent of any process timer. Use existing gateway connection
  scheduling. Hints are disposable and published after committed state changes.
- Preserve owner-only device permissions, conversation replay and all grants.
  No new user operation, model input, device entitlement or permission decision.
- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
