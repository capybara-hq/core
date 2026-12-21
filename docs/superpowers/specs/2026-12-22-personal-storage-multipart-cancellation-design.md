# Multipart cancellation during storage revocation

**Status** — The maintainer approved the two authority boundaries below. This
design and its [implementation plan](../plans/2026-12-22-personal-storage-multipart-cancellation.md)
await independent review before implementation. The baseline is `40ef6851f`.

1. Before sending an authorized CreateMultipartUpload, the kernel may reserve
   the original response read and one AbortMultipartUpload for that exact
   upload on a trusted personal storage installation. Revocation immediately
   stops plugin execution and ordinary network access. Both cleanup phases
   together have at most five seconds after cancellation, without retries.
2. A private route requires a separate, independently revocable kernel grant.
   Every original destination, route, alias and policy constraint still applies.
   Missing or unverifiable evidence closes the path.

Linux run `157014318710` established `begun=1` before revocation, GET released,
`cleanupFailed=1`, `DELETE=0` and `activeUploads=1`. This is the known-ID failure.
A held Create response needs a separate controlled test.

## Two independent failure windows

1. `storageStream` starts pumping before `StorageBinding.write` awaits
   `S3Transport.begin`. The replica's `holdPut` returns on the second pull after
   16 KiB. Even an upstream success observed by the gateway can precede delivery
   of the UploadId to the SDK. Cancelling the invocation at that point can
   discard the only copy of the ID available to the kernel. Closing a binding
   with no ID sends no DELETE.
2. With an ID already bound and the first part waiting for input, retiring
   `ctx.signal` closes the pooled network client and clears `StorageClients`.
   `S3Transport.abort` uses a fresh timeout but reaches the same closed
   `ctx.net.fetch`. A timeout cannot authorize dispatch. The broker logs a
   cleanup failure and the upload remains active.

## What the offline tests prove

`isolated-object-store.test.ts` exercises the actual codec, child registration
handler, storage binding, SDK, `StorageClients`, `createExtensionNet` and pooled
client. The grant reader, DNS and final HTTP dispatch are in memory. The tests
use the existing generic constructor, which carries **no personal admission
proof**. Granting that constructor post-revocation access would violate the
negative controls below.

- Hold the Create response while cancelling the invocation alone, then repeat
  with context retirement and revision withdrawal. Before delivering the response,
  require a failed invocation, cancelled input and refusal of another step.
  Retirement must also prevent new client acquisition and ordinary fetch.
  Release the response and close twice. Expect no DELETE and exactly one
  unconfirmed-cleanup warning. The current broker silently loses that evidence.
- With an ID bound and a part blocked, retire the context first. The current
  broker still tries the retired generic fetch once. The test requires zero
  attempts and zero dispatched requests after retirement.
- On the private route, withdraw the whole revision, just the alias grant key,
  or the configured route while keeping the context open. All three must deny
  the generic abort. A live lease and route provide the positive control.
- Cancel only the codec while the private grant still serves. Hold the DELETE
  acknowledgement and verify the invocation already failed, input stopped and
  new steps fail. Repeat with context retirement during DELETE. Release the
  acknowledgement and close again. Exactly one DELETE may have been dispatched.
  Retirement during that ordinary request must leave unconfirmed evidence.

These tests separate the invocation from binding teardown. They cannot prove
settlement of the public adapter promise or exercise an approved reservation.
Both require the host integration tests specified below.

## Two authorities on the private route

Compose sets `CAPYBARA_NET__PRIVATE_ENDPOINTS__OBJECT_STORE__ORIGIN` to
`http://seaweedfs-s3:8333`. The environment segment `OBJECT_STORE` maps to the
canonical alias `object-store`. The plugin is `object-store-s3`. Today
`create-ctx.ts` checks the alias key with the revision's `PermissionLease`
and passes its signal into `ctx.net`. Whole-revision revocation aborts that
signal even if the alias configuration never changes. Independent key withdrawal
also aborts it. Removing the route can deny access while the key still serves.

### Source of authorization

Use the platform operator's reviewed bootstrap decision. Extend the personal
review with a visible, versioned kernel cleanup clause and hash its canonical
contents into the personal batch. Keep the ordinary grant keys and the generic
review profiles unchanged. The clause authorizes just the response read and
single abort described here. For private storage it also names the exact alias
and reviewed route policy. Mere possession of an existing review hash,
`personal_storage` marker, live alias lease or matching environment is insufficient.

For the shipped personal preseed, share one canonical descriptor for the
fixed Compose route between release generation and the kernel. Include the
plugin, scheme, normalized hostname, effective port, path prefix, operations,
method constraints including POST and DELETE, plugin allowlist, loopback and
Engine exclusions, TLS and proxy mode, and a version of the guarded egress
rules. Expand defaults and sort sets before hashing. Display the private grant
separately in review output. Recompute from effective platform settings on
the target and require exact equality. A custom route requires fresh operator
review of its own descriptor. Public-only approval conveys no private access.
Keep dynamic deployment UUIDs, credentials and resolved addresses out of the
release artifact. Bind them locally at approval or dispatch as appropriate.
Regenerate the personal preseed and verify the launcher passes its exact hash.
An older preseed cannot opt in.

Add `0309_personal_storage_cleanup.sql`. Keep 0308 immutable. Use a platform
singleton `extension_storage_cleanup_policy` in the deployment database with
deployment UUID, profile generation, approved batch, exact storage revision and
grant generation, scope (public or specific private alias), policy digest,
enabled flag, monotonically increasing bigint epoch and last change kind.
The row is a durable fence. Retain disabled tombstones, prohibit deletion or
reset, fail closed on overflow and compare epochs without JS number conversion.
Missing rows deny use. No secrets, object identifiers or reusable network tokens
belong in this table.

- Initialize once inside the successful personal bootstrap approval transaction
  after verifying the exact grant and profile. Resolve the deployment binding
  from trusted startup configuration. Reapplying a preseed is idempotent and
  can never clear a tombstone, replace a different binding or advance consent.
- Provide a narrow platform operator action in the bootstrap CLI to withdraw
  cleanup by deployment and expected epoch even after whole revocation.
  Show current epoch and descriptor in review. Require explicit CLI approval
  of the current hash and expected epoch to replace or restore a binding,
  including a new generation. Validate the live grant, route and profile again
  in the transaction. Ordinary key restore, restart and config approval cannot
  perform this action. Audit actor, reason, epoch and descriptor digest in the
  same transaction. No extension, org or network-facing minting interface.
- Require this binding for personal multipart Create. If it is absent, disabled
  or inconsistent, fail before Create. Preserve ordinary non-multipart behavior.
  A private route also requires the serving revision's live alias key and the
  real guarded route at Create. The separate permission gives no ordinary access.

### Ordering withdrawals and route changes

Serialize mutations against the primary database. Writers take locks in one
documented order (profile, relevant grant, policy, then attempt where needed),
omitting unused rows. Use transactional row updates and compare-and-set on the
expected identity and epoch. Read back the locked state after waiting. Apply
these rules to every grant writer, including bootstrap replacement and restore.

| Committed event | Effect on an existing reservation |
| --- | --- |
| Exact whole withdrawal through `RevisionGrants.revoke` alone | Record the exact grant generation and whole-withdrawal cause in the same transaction, preserving the enabled epoch. Stop ordinary access. Only operations already reserved can finish cleanup. |
| `revokeKeys`, including the last key, alias retirement, a changed key set, restore, supersession, profile or credential replacement | Disable the affected binding and increment the epoch in the mutating transaction. Conservatively include unrelated changes on the bound grant. |
| Independent operator withdrawal or route, alias or policy change | Disable and advance even if the extension is already revoked. Reapproval advances again. |
| Missing cause, conflicting state or unrecognized transition | Deny. Whole withdrawal cannot enable a disabled record or overwrite invalidation. |

Use a migration trigger on the bound grant to fence mutations even from other
write paths. Allow the whole exception only for the exact live-to-revoked
transition with unchanged authority fields, no withdrawn alias, no key-based
revocation and a matching transaction-local intent recorded by `revoke`
under the policy lock. Consume that intent in the trigger. Every other change
to authority or deletion invalidates the epoch. Validate the exact grant row
and committed cause alongside policy at use. Never infer whole withdrawal from
`state`, `revoked_by_keys` or an aborted signal alone. A failed transaction
publishes nothing. Concurrent or same-transaction independent denial wins.
If whole withdrawal wins first, a subsequent explicit alias withdrawal must
still fence cleanup. Route that intent to the policy withdrawal in the same
command transaction before the live-only key path, authorize against the
exact historical binding and commit the fence even when no live key remains.
Report that outcome distinctly. A rejected or unauthorized command cannot
claim success or mutate the fence.

Make reviewed route inputs immutable during a serving profile incarnation.
All supported changes to these inputs first withdraw centrally, then drain
old holders before publishing replacements. Reject hot application without
that barrier. Compare effective configuration at profile admission and on
each use. A divergent replica refuses admission and fences the old binding
before using changed settings. A local change synchronously increments a
local invalidation counter and aborts owners before exposure, even on A→B→A.
Keep the path closed on failed synchronization. Treat raw edits to inactive
files as pending configuration. Only a coordinated activation changes policy.
Revalidate DNS and actual pinned peer at send. Never move to another address,
proxy, alias or connection route on a DNS change. Require the same guarded
connection for cleanup and reject lost or unverifiable peer continuity.

### Cross-replica dispatch and cancellation

Record a short-lived platform attempt in `extension_storage_cleanup_attempts`
in 0309 before Create, keyed by random operation UUID with owner incarnation,
binding epoch, phase and expiry. Store no vendor identifiers or credentials.
Only the original in-memory owner can use it. Require a current profile lease,
exact grant, policy and local admission for reservation. Bound attempt lifetime
by the operation limit plus cleanup allowance. Reclaim expired rows in bounded
batches at admission and remove acknowledged terminal rows. Before sweeping
an unacknowledged expiry, persist an unknown-drain marker against its epoch.
Row absence alone never proves a successful drain. A crash grants no replay.

At cancellation, before continuing a pending read and before abort dispatch,
pause further consumption and use fresh primary reads, bypassing grant
caches and replica lag. While cleanup
I/O is outstanding, subscribe to transactional PG notifications on the deployment policy
channel and recheck the
primary at most 100 ms apart with a 100 ms maximum proof lifetime. Share the
policy check across affected owners on a replica. Cancel on notification,
lost subscription, stale proof, pool starvation, timeout, mismatch or loss of
profile freshness. Schedule checks only while work exists. A missed event
cannot authorize a new send. Recheck after every asynchronous preparation.

Prepare the exact signed request and guarded connection first. Serialize the
final one-use claim with withdrawal by locking the policy and checking the
attempt, binding, cause, deadline and live profile in a short transaction.
Atomically change reserved to spent and record dispatch intent before external
I/O. Commit is the logical dispatch point. An earlier withdrawal prevents the
claim. Unknown commit result burns the attempt. Immediately on confirmation
recheck local cancellation fences, deadline and connection identity and hand
off synchronously with no queue, reconnect, asynchronous signing or extra
resolution. If immediate handoff is unavailable, suppress the send. Hold no
SQL transaction across HTTP. Apply equivalent live-only checks at Create.

A later withdrawal cancels already admitted I/O. Database commit and physical
wire delivery cannot be atomic. Distinguish fenced from drained in operator
results. Track outstanding handoffs by epoch in the attempt rows. Independent
withdrawal closes admission at commit, signals holders and reports drained
only after their terminal acknowledgements or verified expiry and owner
shutdown. Report pending or unknown when unconfirmed. Never wait for draining
to revoke the extension or settle its call. A lost reply, paused replica or
late result cannot reopen a claim. No cross-replica recovery worker.

## Trusted admission path

1. In `ExtensionHost`, select only the required bootstrap installation whose
   verified release placement matches the live admission generation. Reuse
   `personalStoragePlacement` checks for npm name, version, integrity, archive
   SHA-256, entry and tree digest. Require the exact local profile lease,
   personal slots, role, revision, instance and grant, with no general backend.
2. Pass a host-owned, opaque reservation factory from the verified setup branch
   through `isolatedRevision`, its descriptor binder and the object-store call
   closure. Keep it outside `ctx`, child descriptors, RPC arguments and SDK
   objects. A name, config flag, storage gate, raw identity or generation supplied
   by a caller conveys no authority.
3. Recheck the actual serving instance, profile freshness, exact grant generation,
   configuration identity and normal route authorization at the host's admitted
   Create step, before any dispatch. Bind the reservation to this operation and
   this generation. No issuance after cancellation, during staging, on a probe
   or from a stale instance. Reserve capacity before sending Create. If required
   proof or capacity is missing, refuse reservation and never send an unprotected
   personal Create that depends on it.
4. Keep only the operation-specific cleanup state inside the kernel. A subsequent
   revision cannot inherit or redeem it. Loss of deployment identity, profile,
   route authority or credential validity stops the cleanup path immediately.
   No successor configuration may redirect or re-sign the old upload.

At the final guarded send in `s3-request-handler.ts`, match the signed Create
against the host's operation using the canonical path, query and headers.
Use an internal restricted exchange in the existing guarded network layer.
The owner takes charge of the Create reader before any bytes leave. Keep its
connection exclusive to Create and the optional abort, outside ordinary
`StorageClients.clear()` and pool teardown. Parts, completion and GET still use
ordinary clients. Preserve all limits and pin checks, reserve one connection
per operation and cap owners at the smaller of the role's storage concurrency
limit and 16. A closed connection ends the exception. Never detach or revive
a generic fetch. Only a fixed kernel abort signer can use the reserved exchange.
Freeze the original signing scope and credential version. A credential rotation
must pass the same withdrawal barrier. No provider callbacks after cancellation.

## Call settlement and cleanup lifetime

At the baseline, `revision.ts` awaits `storage.close()` in the object-store
call's `finally` block. A pending DELETE therefore delays the caller even if
the codec has already failed. Waiting for a late Create response there would
extend the same problem. Returning an untracked promise would lose accounting
and shutdown guarantees.

Give the kernel a bounded, replica-local owner for reservations
before Create dispatch. Cancellation synchronously seals the binding, rejects
new steps, stops the source and aborts ordinary work. The adapter's `finally`
must only finish local teardown and transfer the already registered state.
Settle the public call immediately without waiting for network I/O. Release the
lane, codec and input buffers independently of cleanup. Keep no extension
context, reusable client, worker or general grant alive for this purpose.

Install cancellation listeners before starting the codec. Race the public
adapter against the linked invocation, context, grant and lane stop signals.
On first loss, synchronously seal, stop pulling, initiate source cancellation
and reject the public promise even if the codec, input return or Create hangs.
Observe late settlement without returning data or accepting new steps. Replace
the awaited network close in `revision.ts` with idempotent local teardown.
Keep worker termination and lane retirement tracked by their normal owners.
Do not return a busy lane to service. An ordinary binding loses its network
immediately on retirement and must also account for an unconfirmed Create.

The owner tracks a single terminal promise and admission charge per operation.
A bounded response reader must already own the original Create exchange at
dispatch. Do not revive an aborted request. Before cancellation, the original
request deadline bounds it. The first cancellation starts a single absolute
monotonic deadline of at most five seconds, shortened by any earlier applicable
transport, credential, profile or shutdown deadline. Start on the earliest
cancellation, failure or teardown requiring cleanup. Pair monotonic elapsed
time with a wall-clock ceiling to cover suspension. Fail closed on clock
uncertainty. Include PG pool acquisition, verification and handoff. A local
deadline aborts sockets even when a database operation stalls. Fence late
callbacks and let durable intent expire if terminal persistence fails.
Subtract elapsed time before every wait,
including policy checks, response parsing, signing and DELETE. Never restart
the budget on a second close, a late ID or a new phase. Stop admission on
shutdown, drain only within the remaining shutdown budget, then abort outstanding
I/O, discard credentials, release charges and report uncertainty exactly once.
Count cleanup owners in profile drain. On incomplete drain stop renewal
and leave the PG lease to expire. Never release it early. No retries,
durable job or transfer to a different replica.

## Transport limits

- Only the host broker for the admitted personal store may reserve cleanup. Bind
  the deployment, revision, generation, original credential identity, immutable
  signed request destination, policy, bucket and fully prefixed key at admission.
  Take the UploadId only from the matching successful create response. Treat it
  as opaque data encoded once in the uploadId query parameter. Ignore any
  endpoint, Location, bucket or key claimed by the response when choosing the
  destination. Reject mismatched binding evidence.
- Keep the reservation private to the kernel. Expose no reference to the
  extension, RPC, SDK, another operation, another generation or another replica.
  The only permitted request is one signed DELETE for the bound multipart upload.
  No bare object DELETE, listing, create, part, completion, redirect, retry,
  region fallback, credential refresh or arbitrary request is permitted.
- Preserve the original guarded egress route including destination, TLS checks,
  DNS pinning, proxy and private endpoint constraints. Enforce any stricter
  current policy. Refuse if the original route cannot be verified or has been
  withdrawn. No direct connection, alternate address or generic network client
  may be introduced. Never reopen the old pool or defer context retirement.

## Create and cancellation ordering for an approved reservation

| State at cancellation | Kernel action |
| --- | --- |
| Create has not left the host | Prevent dispatch and release the reservation. |
| Create was dispatched, response pending | Stop the caller immediately. Receive only the already dispatched create's bounded response through the original transport under the remaining budget. Never resend Create. |
| Matching success yields a valid ID before expiry | Atomically bind that ID to the original request. If cancelled, skip all part and completion work and spend the remaining budget on the single abort. |
| ID was already bound | Cancel part processing immediately and claim the same single abort. |
| Completion already succeeded | Release the reservation. Never delete a completed object. |
| Create outcome, ID, completion or abort cannot be confirmed | Record uncertainty. Never guess an ID, discover one by listing, or replay a request. Discard late results after expiry. |

Limit the decoded Create response to 16 KiB before SDK parsing. Require
successful status and one well-formed result with exactly one nonempty opaque
UploadId of at most 1024 UTF-8 bytes, without controls, duplicate elements,
DTD or external entities. Reject conflicting bucket or key fields. Bound
DELETE responses too. Accept only confirmed service success. An in-flight
completion with unknown outcome remains uncertain even after an abort reply. An accepted Create with a lost response can
leave an upload that the kernel cannot identify safely. Process death can also
lose in-memory state. This design provides bounded cleanup attempts and
evidence, without a durable recovery guarantee.

## Acceptance contracts

Exercise the real host admission path and the public store returned by
`revision.ts`. Use controlled response and acknowledgement gates, with an
injectable monotonic clock for deadlines. Observe the public put promise and
the cleanup owner's terminal result separately.

- Hold the successful Create response across simultaneous invocation cancellation,
  whole-revision revocation and context retirement. Before releasing any gate,
  assert public call failure, source cancellation and denial of new work. With
  explicit personal proof and continuing route authority, release a valid ID
  inside the budget. Require one bound DELETE, no part or completion, one
  terminal result and zero remaining charges. Hold its acknowledgement to prove
  the public failure remains independent. Repeat with an already bound ID.
- For each timing repeat with absent proof, a forged descriptor, general
  isolation using the same plugin and endpoint, a stale profile, a different
  role, mismatched release identity, wrong grant generation and a replacement
  instance. Assert zero exceptional dispatches. Ordinary access remains closed.
  Include a valid private lease at admission so these cases cannot pass merely
  because the original route was unreachable.
- Independently revoke the alias key or change its policy before the ID arrives,
  before DELETE dispatch and during DELETE. Require zero new sends after the
  fence, cancellation of outstanding I/O, one unconfirmed result and no retry.
  Repeat with concurrent extension revocation and with removal followed by
  restoration. A matching configuration value cannot restore a spent authority.
- Expire the budget while waiting for either response. Deliver an ID just before
  expiry and verify DELETE gets only the remainder. Late, oversized, malformed
  and ambiguous responses must never grant a new send. Repeated cancellation,
  shutdown and late acknowledgements must not duplicate the terminal result.
- Exercise the primary fence on two replicas with delayed notifications,
  transaction rollback, a rejected stale epoch, last-key denial, independent
  withdrawal after whole revocation, simultaneous changes, alias A→B→A,
  connection loss and a paused sender on both sides of claim commit. Require
  a single spent intent, no dispatch on uncertain commit and truthful drain
  state. Verify policy unavailability cancels outstanding work within its
  proof lifetime even if the five-second deadline has time left.

## Evidence and acceptance

Use the existing role-local `capybara.isolation.storage` channel. Snapshot
`beginMultipart` successes and failures at revoke entry and terminal state.
The event fires at step exit. A failure can follow a successful create, and
`uploadPart` exit cannot establish part entry. Count the exact warning
`Object storage multipart cleanup failed` for the store plugin with warning
logging enabled. HTTP status zero means no recognized service status. It
cannot distinguish a closed context from other transport failures.

Record one terminal cleanup outcome per cancelled upload with
bounded reason codes such as `not_sent`, `abort_acknowledged`, `id_unavailable`,
`route_refused`, `deadline_expired` or `abort_unconfirmed`. Include whether
create was dispatched, whether an ID was bound, whether abort was dispatched,
elapsed time and a sanitized HTTP status. Never log keys, upload IDs, URLs,
signatures, credentials, response bodies or raw vendor errors. Missing evidence
and failed cleanup must remain visible independently of caller cancellation.

In acceptance tests, track GET connection release separately from upload cleanup.
Pair successful creates and aborts by exact path and ID inside the gateway.
Distinguish DELETE arrival from its successful response. Independently check
the store for both unfinished uploads and committed objects using the test
operator's own authority. Keep that inspection out of the production broker.

## AGENTS.md rules touched

- **Extensions and kernel** — Revocation fails closed. Per-revision grants,
  isolated execution and the existing network policy remain mandatory.
- **Object storage** — The kernel owns scope prefixes, credentials and upload
  identity. The provider cannot select cleanup targets.
- **Multi-replica discipline** — A local response proves only that operation's
  outcome. This design creates no shared in-memory authority or background retry.
- **Migrations** — 0309 adds deployment-wide platform tables. Record ownership
  in the erasure catalog and verify the actual PG schema fingerprint.
- **Tests** — The offline regressions live in the existing kernel unit test file and
  require no database, container, external endpoint or fixed sleep.
- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
