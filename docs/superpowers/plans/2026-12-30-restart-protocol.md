# Same-enrollment restart protocol and durable delivery

Follow the [owner decision](../specs/2026-12-29-same-enrollment-restart.md)
and the [device evidence phase](2026-12-29-same-enrollment-restart.md)
for #2410. The first phase can only preserve a local observation. The
following phases add independent checks. Keep production preparation
unreachable until all participants can finish or cancel the protocol.
Do not install a binary on a personal device or request a reboot to test it.

## 2A. SDK contract, high risk

Use a private, bidirectionally negotiated capability on protocol 10.
Require personal macOS host services and an authenticated machine ID.
Negotiate support in both directions before sending any restart controls.
Use localRestartV1 in the raw hello body features list. The device
protocol parser drops unknown features. Validate the complete raw list
before projecting it, then require parsed host consent and hostServices.
Strip localRestartV1 from the incoming staged report alongside other
reserved offers in staged-observation.ts before constructing the hello.
Only device-local may negotiate it. Advertise only from a capable device,
and only within the hello byte limit without displacing another feature.
The gateway echoes an optional literal true on ready only after the offer.
Old ready parsers are strict. Never echo to a device without the offer.
Prove old peers can still connect with the feature off. No version inference.
A feature flag is never evidence of authorization.

Add a separate closed codec beside plugin-sdk/src/dial-in.ts. In this
phase do not register any messages with live handlers. Define the following
directional frames. There is no generic plugin call, remote command,
arbitrary payload, path supplied by a browser or automatic retry of a turn.

- Gateway to device. A challenge has phase prepare, observe or confirm.
  Bind a unique attempt, one-use nonce, live connection ID, immutable
  scope, issued time and deadline. Only prepare carries the full local
  projection. Observe and confirm bind the new boot. Only confirm carries
  the consumed review ID. A separate cancel frame names the exact scope
  and sequence. Cancellation cannot revoke a committed decision.
- Device to gateway. A proof returns the matching phase and challenge
  identity, old boot, new boot when required and continuity proof. A
  refusal reports only the attempt and a closed reason. Never expose a
  launcher token, credential, private fingerprint or journal bytes.
- Gateway to device after commit. Deliver one decision ID, exact scope,
  observed boot and the complete ordered work projection on the currently
  authenticated connection. Device receipts name the decision, scope,
  connection and exact acknowledged work IDs. A final receipt additionally
  attests durable completion. Use a fresh server nonce for each delivery
  and authenticate responses against the original pin. No receipt can
  create a decision. Bind each delivery and acknowledgment to its
  direction, exact subset, decision, phase, pin, snapshot, scope digest,
  current boot, connection, nonce and deadline. Never union subsets
  across decisions. Empty or extra rows invalidate the whole packet.
- Gateway to device after all acknowledgments commit. A fresh finish
  challenge carries the same decision and full work projection. The
  device returns a separately authenticated finished acknowledgment only
  after durably releasing that precise fence. A repeated finish uses
  the journal tombstone and never modifies a successor.

Reuse the private journal fields. A scope has a unique snapshot UUID,
positive safe-integer sequence per enrollment, org, device, owner, consent
epoch, expiry in epoch milliseconds and lowercase SHA-256 scope digest.
The local projection includes original machine ID, local-agents.agents,
placement ID, positive generation, service digest, relative entry, old boot
and distinct sorted tree IDs. Match existing placement and path parsers.
Only accept canonical lowercase v4 boot UUIDs. Observe and confirm require
two different boots. Scope and proof input use fixed-order versioned
tuples with separate domain labels per phase, including every challenge
field, direction and the pinned machine. Reuse the existing continuity key
implementation. Never accept an enrollment-debt message as a proof.

Reject unknown or duplicate members before normalization at every depth.
Limit all lists to 1 through 4096 entries and refuse duplicate or unsorted
identities. Check UTF-8 bytes of the complete encoded frame against both
the negotiated limit and a 512 KiB protocol ceiling. Check every required
message fits before preparation. Never truncate or partially prepare.
Reject a repeated nonce even on a different replica. Use a 24-hour
preflight lifetime and a five-minute review capped by remaining preflight
time. Expiry ends eligibility before commitment. After commitment use
fresh delivery challenges independent of the original review deadline.
Challenge lifetime is positive and at most 15 seconds. The verifier uses
database time after all lock waits. Expiry at equality fails.

Write codec and canonicalization tests first. Cover direction, phase
confusion, mixed service, same-count substitution, invalid boots, nested
duplicates, malformed or oversized input, signature input stability,
old peers and refusal on generic paths. Generate the SDK report and patch
changeset before any consumer branch. Obtain independent task and final
reviews and run fast and affected tests.

## 2B. Kernel storage and eligibility, high risk

Add a new numbered migration with forced org RLS and composite org keys.
Store the following separately from enrollment debt and ordinary receipts.

- One monotonic cursor per enrollment and service. Allocate a sequence
  under the enrollment lock. Preserve its high-water mark through expiry
  and cancellation. Increment an authority generation in the same
  transaction as changes to any eligibility input that can change back.
  Inventory owner, enrollment, grant, service, seal and work mutation
  paths and test each invalidation before enabling preparation.
- Attempts keyed by org and snapshot. Persist device, owner, machine,
  original pin reference, authority generation, placement identity,
  old boot, immutable scope digest, expiry, phase, current challenge
  identity and lease, observed boot and optional committed decision ID.
  Use one unique active attempt per enrollment and service. Keep committed
  delivery active until completion. Expired uncommitted attempts are
  explicitly closed under lock before replacement.
- Immutable work rows keyed by org, snapshot and tree. Include instance,
  binding and revision, conversation, dispatch and acceptance identities.
  Reject any duplicate binding or conversation. Recompute the sorted
  projection under lock before each transition. A digest cannot stand in
  for the full comparison.
- Reviews keyed by org and opaque review ID, single use, bound to browser
  session, owner, connection, snapshot, observed boot and deadline.
  Store a unique decision per snapshot and durable delivery progress per
  decision and tree. Enforce one terminal journal acknowledgment. Include
  erasure, retention, index and privilege checks in the migration tests.

Use the existing owner and device locking order. Match the active
device_machines row with its original debt_commitment, reject a missing
pin or sticky debt_key_unavailable, and keep the original boot independent
of the mutable hello. Match device_service_placements, device_work_bindings,
device_host_decisions and device_local_launches in both directions.
Require a sealed superseded placement, stopping work, dispatched and
accepted launch evidence, no handoff, ordinary stop, other work or
delegation. A display record alone cannot attest launch. If history is
incomplete, refuse. Do not infer dispatch from a pending tree.

## 2C. Authenticated delivery and owner interaction, high risk

1. Only the interactive owner can prepare from the device page. Use
   SessionOnly, approvals.decide and the existing device ownership checks
   under the org guard. Exclude these operations from token and platform
   tools. GET reads only saved state. POST prepare derives scope on the
   server. Persist intent and outbox before contacting the device.
2. Route to the current gateway lease. The device checks closed admission,
   occupants and enrollment under service serialization and writes the
   phase-one journal before responding. Require a verified response and
   committed platform preparation before displaying reboot readiness.
   Refuse on timeout. A retry uses a fresh nonce for the same live scope.
   Show the absolute eligibility deadline and the risk of losing the
   recovery path if it elapses after reboot. Require a fresh preparation
   on the original boot when less than an hour remains before reboot.
   Do not extend a snapshot. After a boot change, expired or lost evidence
   leaves an explicit unresolved stop requiring separate support review.
   Never suggest another reboot as a way to recreate that evidence.
3. On reconnect, require the same enrollment and a captured journal,
   current observed boot, no active occupant, no new launcher and unchanged
   work. Before enabling preparation, extend the private journal to bind
   the original launcher identity, original placement and the exact
   expected placement bytes after confirmExit changes only launch to
   exited. Keep hashes and any token references private. Persist this
   association before cleanup. Preserve an immutable placement generation
   and a monotonic mutation fence through the expected exit transition.
   Cover a crash before confirmExit, after placement replacement with
   the original launcher still present, and after launcher deletion.
   In the first two cases finish ordinary cleanup and verify the last
   state before proving anything. Require the saved successor projection
   and no intervening mutation. Never accept a same-name replacement.
   Never reconstruct a missing preparation from an exit. Refuse another
   boot. A connection change invalidates uncommitted reviews and challenges.
4. The owner opens a review showing the device, service, conversations
   and the full-state-copy limitation. No preselected confirmation.
   POST only the opaque review ID for confirmation. Consume it atomically
   and issue a fresh confirm challenge. Closing or cancelling a review,
   expiry of that review or losing a session invalidates the review and
   its challenge only. A fresh observation and a new owner review are
   required within the original snapshot lifetime. Only an explicit
   abandonment of the entire preparation before commit owes exact device
   cancellation. Explain before abandonment that it can permanently
   prevent recovery after reboot. Serialize abandonment against commit.
   No user action can supply evidence.
   On a missing response, offer an explicit retry after 15 seconds. After
   invalidation, offer it immediately. A retry names only the snapshot and
   preflight phase. Revalidate the signed-in owner, work and negotiated route.
   Bind the wakeup to this connection and the prior challenge count. Under
   lock, require the same generation, no live review and no outstanding
   challenge before sending a fresh probe. A retry never confirms a review,
   extends a deadline or creates a new preparation. A passive read only
   shows progress. Do not contact the device in response to a page view.
5. Revalidate the full set, authority, clock, session and proof in one
   transaction. Write an audited restart decision, consume the attempt
   and owe delivery through the outbox. Use deterministic job IDs. A
   concurrent ordinary stop invalidates the uncommitted snapshot. Never
   write a synthetic daemon receipt.
6. Persist the exact committed mapping locally before acknowledging work.
   Keep a durable fence during partial progress. Resume only that mapping
   on a fresh authenticated lease after revalidation. Neither a stale
   cancellation nor an expired preflight may replace it. Store per-row
   progress in the journal without removing any pending trees. The final
   receipt attests all journal rows are durable, not that work is released.
   In one platform transaction verify every receipt and journal completion
   and owe the finish challenge. Only this finish permits one atomic
   placement rewrite removing the exact pending and stopping sets, with
   a distinct restart decision marker, never an ordinary stopped receipt.
   Journal the intended before and after projections first. Recover an
   interrupted rewrite only against those projections and the marker.
   Preserve the terminal tombstone. The platform keeps retirement blocked
   until finished is verified and recorded. Reconnect must resend finish
   for the committed work even if the local pending set is now empty.
   Test loss and duplication of each acknowledgment and interruption on
   both sides of the last row, finish rewrite and terminal tombstone. Recheck
   replacement permission separately. Never launch or resend a message
   as an effect of accepting the proof.

## Integration gates

Give SDK, storage, gateway, device and Web separate task branches and fresh
independent reviewers. Sequence each consumer after its contract. Require
a visual decision before implementing the owner controls. Use synthetic
devices and a two-replica kernel. Exercise lock waits past expiry, stale
leases, change away and back, simultaneous reviews, duplicate deliveries,
cancel versus commit, erasure and crash boundaries before and after each
durable write. Prove the existing receipt, revoked-enrollment and same-boot
paths are unchanged. Test that a missing prerequisite leaves all pending
trees fenced. Record the first delivery with three distinct conversations
and repeat with arbitrary bounded sets. Require final independent review,
fast checks, affected tests, CI and artifact verification per phase.
Real installation, restart and owner confirmation require separate consent.
