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

The offline tests in `isolated-object-store.test.ts` use the real binding, codec,
SDK, storage clients and extension network pool. A memory dispatcher simulates
the store and a lookup seam supplies a fixed address. The first test holds the
success response across invocation cancellation with a live context. The second
waits for a successful create and the part buffer reservation, then retires the
context before closing the binding. In each case the source must cancel, the
call must fail and the dispatcher must see exactly one matching abort. A normal
fetch through the retired context must still fail.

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
- Revoke dispatch, stop input and cancel ordinary calls and downloads immediately.
  Keep no worker alive for cleanup. Start one monotonic five-second deadline at
  the first cancellation, capped by any earlier hard shutdown deadline. All
  waiting, response parsing, signing, dispatch and response handling share it.
  Concurrent close, error and cancellation paths join the same cleanup result.
  Consume the reservation before dispatch and discard retained material at
  completion or expiry. Bound outstanding reservations with host admission
  capacity and release their accounting only when settled or expired.

## Create and cancellation ordering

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
- **Tests** — Both regressions live in the existing kernel unit test file and
  require no database, container, external endpoint or fixed sleep.
- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
