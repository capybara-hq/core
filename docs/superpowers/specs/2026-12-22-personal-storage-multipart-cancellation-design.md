# Multipart cancellation during storage revocation

**Status** — Proposed for a maintainer decision. The tests reproduce the failure on
`80f0d8a72`. No production change or additional authority is approved by this document.

## Decision needed

May the kernel reserve a single abort for an exact upload before dispatching its
authorized CreateMultipartUpload request? The reservation would let the kernel
finish reading that request's bounded response and issue one AbortMultipartUpload
after cancellation. Both actions share one five-second cleanup budget. The
extension loses all execution and network authority immediately.

Without that decision, keep the existing permission boundary. Cancel all work
immediately and record unconfirmed cleanup when normal authority no longer permits
an abort. A storage-side incomplete-upload expiration rule can mitigate residue
if the operator already has one. It cannot establish timely cleanup. Do not
silently accept residue or relax the acceptance test.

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

The proposed exception needs an explicit decision for private routes. The
existing lease cannot authorize cleanup after revocation. Never retain its
permission, suppress its signal, or infer continued authorization from unchanged
host configuration. A separately approved kernel reservation would require a
trusted, independently revocable route decision bound before dispatch.

| Change | Ordinary extension access | Proposed kernel cleanup |
| --- | --- | --- |
| Only the extension revision is revoked | End immediately, including its alias signal | Only a previously reserved abort may proceed if independent route authority still stands. |
| Alias key independently withdrawn, alias removed or remapped, policy tightened or route identity changed | Apply current denials immediately | Refuse before dispatch, cancel any pending read or DELETE and record uncertainty. |
| Concurrent changes, missing provenance, stale policy or an ambiguous revocation cause | Fail closed | Deny cleanup. No assumption that the revision was the only cause. |

Current signals alone cannot distinguish those causes. Require an authoritative
route version and independent withdrawal fence, including during response
drain and dispatch. Invalidate on intervening changes even if the same settings
return. If such proof is unavailable, leave private cleanup disabled. Retaining
a snapshot, dropping the grant signal or creating another ordinary client cannot
satisfy this condition.

## Trusted admission path if approved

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

## Call settlement and cleanup lifetime

At the baseline, `revision.ts` awaits `storage.close()` in the object-store
call's `finally` block. A pending DELETE therefore delays the caller even if
the codec has already failed. Waiting for a late Create response there would
extend the same problem. Returning an untracked promise would lose accounting
and shutdown guarantees.

If approved, give the kernel a bounded, replica-local owner for reservations
before Create dispatch. Cancellation synchronously seals the binding, rejects
new steps, stops the source and aborts ordinary work. The adapter's `finally`
must only finish local teardown and transfer the already registered state.
Settle the public call immediately without waiting for network I/O. Release the
lane, codec and input buffers independently of cleanup. Keep no extension
context, reusable client, worker or general grant alive for this purpose.

The owner tracks a single terminal promise and admission charge per operation.
A bounded response reader must already own the original Create exchange at
dispatch. Do not revive an aborted request. Before cancellation, the original
request deadline bounds it. The first cancellation starts a single absolute
monotonic deadline of at most five seconds, shortened by any earlier applicable
transport or shutdown deadline. Subtract elapsed time before every wait,
including policy checks, response parsing, signing and DELETE. Never restart
the budget on a second close, a late ID or a new phase. Stop admission on
shutdown, drain only within the remaining shutdown budget, then abort outstanding
I/O, discard credentials, release charges and report uncertainty exactly once.
No retries, durable job or transfer to a different replica.

## Proposed limits if approved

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

Bound the response before SDK parsing with an explicit small byte limit and
reject malformed or ambiguous IDs. An accepted Create with a lost response can
leave an upload that the kernel cannot identify safely. Process death can also
lose in-memory state. This proposal provides bounded cleanup attempts and
evidence, without a durable recovery guarantee.

## Acceptance contracts for missing interfaces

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

## Evidence and acceptance

Use the existing role-local `capybara.isolation.storage` channel. Snapshot
`beginMultipart` successes and failures at revoke entry and terminal state.
The event fires at step exit. A failure can follow a successful create, and
`uploadPart` exit cannot establish part entry. Count the exact warning
`Object storage multipart cleanup failed` for the store plugin with warning
logging enabled. HTTP status zero means no recognized service status. It
cannot distinguish a closed context from other transport failures.

If approved, record one terminal cleanup outcome per cancelled upload with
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
  outcome. This proposal creates no shared in-memory authority or background retry.
- **Tests** — The offline regressions live in the existing kernel unit test file and
  require no database, container, external endpoint or fixed sleep.
- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
