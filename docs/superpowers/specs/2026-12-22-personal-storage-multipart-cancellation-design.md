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
  If approval precedes first installation, store a non-serving pending
  consent for that exact required pin, grant and profile. The first matching
  install and promotion still advance the epoch. Consume pending consent
  once under lock after verifying the expected initial transition and all
  final identities, before first admission. Allow no reservations while
  pending. Any other mutation, withdrawal or mismatch cancels it permanently.
- Show the current epoch and descriptor in operator review. Require explicit
  CLI approval of the current hash and expected epoch for replacement or
  restoration. Validate the live grant, route and profile under lock and
  audit consent transactionally. Ordinary key restore, restart and config
  approval cannot perform this action. No network-facing minting interface.
- Require this binding for personal multipart Create. If it is absent, disabled
  or inconsistent, fail before Create. Preserve ordinary non-multipart behavior.
  A private route also requires the serving revision's live alias key and the
  real guarded route at Create. The separate permission gives no ordinary access.

### Transaction order and mutation coverage

Use the primary and one lock order across writers and readers. Acquire any
existing outer authorization and bootstrap batch locks first, in that order
where applicable. Sort plugin locks by bytewise
name. Never acquire those locks from a policy callback. Within that envelope
take only the following required stages, always moving forward.

1. Take `PluginInstallLock` for every affected name in sorted order, including
   missing installs and promotion targets. Take any single-provider locks in
   point order after install rows are locked by name. Take sorted
   `PluginDeploymentConfigLock` locks after installs as in admin cutover,
   then config and secret rows in key order. Config-only writers skip
   installs and never return for them.
2. Lock grant rows by (plugin, version, sha512, numeric generation), including
   predecessors, continuations and restore targets. Serialize new generations
   under the install lock. Order associated scope rows by org ID. Use the
   strongest required mode on first acquisition. Re-read after waits and
   abort stale plans if a newly required predecessor was missed.
3. Finish all install and grant writes using these locks, then lock the
   profile singleton and lease rows by incarnation UUID. Prelock the sorted
   set before expiry pruning. Renew takes profile then lease. Release takes
   lease alone. Neither goes back for a grant.
4. Finish with **global grant epoch → cleanup policy → cleanup attempts**
   (attempts in operation UUID order). Any transaction that can touch both
   fences must first lock `extension_grant_epoch` at `id = 1` with
   `SELECT ... FOR UPDATE`, then lock or insert the policy singleton, then
   lock attempts. Fail closed on a missing global row. A pure attempt or
   policy path may skip the global lock only if it cannot cause a grant
   epoch bump, including via deferred work. Never acquire a skipped lock
   later. A policy-only withdrawal needs no later live grant lookup.

Use one finalization routine for explicit settlement and the 0309 deferred
constraint trigger. Both take the global row first, even when the current
fact appears unrelated to a grant. An earlier deferred bump already owns
that row. If finalization runs first, its lock lasts through commit, so
the existing bump updates a row already held. This protocol is independent
of table write order, event queue order and trigger names. Leave 0234 and
0235 unchanged. Prelocking neither increments the counter nor sets the
transaction-local bump marker. Preserve the existing once-per-transaction
bump and audit-only exclusions.

After entering stage 4 forbid new upstream locks, writes to monitored
tables, early constraint firing during business writes and deferred work
that would acquire an earlier lock. Finish all required upstream locking
for audit and foreign keys beforehand. A later callback may reuse an
already held lock or return on empty facts. It cannot discover new rows
to lock out of order. Reject late mutations and roll back the transaction.
Keep this final section short, with no network work.

Split `ProfileStore.acquire`'s joined share lock into ordered install and grant
locks, recheck the exact package match, then acquire profile and lease. Use
the same sequence for reservation and final claim. In `BootstrapReviewService.approve`
plan the entire batch including skipped-but-restorable entries before
`grantAll`. Prelock the union across names and revisions, including rows
needed by promotion. Run grant, reopen, restore and promotion under these
locks. Move `profiles.approve` past the restore loop on a shared finalization
path including the zero-restore return. Revalidate final serving identity,
then finalize cleanup policy. Apply this order to every batch entry point.
A restore cannot implicitly approve cleanup.

Use row triggers in 0309 to append transaction-private change facts to a
platform staging table keyed by transaction ID and event sequence. Capture
old and new identity, kind and authority-field change flags only. Do not
lock either fence in these early triggers. The shared stage 4 routine
consumes the transaction's facts at commit for implicit writers or during
explicit settlement before deciding consent. Deferred callbacks find
explicitly consumed facts empty. Rollback discards facts and decisions
together. Keep staging rows out of shared authority and forbid bypass via
truncation or disabled triggers.

| Fact affecting the personal store | Decision |
| --- | --- |
| Sole exact live-to-revoked transition with unchanged keys and authority, no disabled alias and matching one-use intent from `RevisionGrants.revoke` | Consume the intent for that transaction and generation. Record whole withdrawal while preserving an enabled epoch solely for pre-existing reservations. |
| Any grant INSERT for the plugin, including a new generation with identical identity, an authority UPDATE, scope or key change, or DELETE | Invalidate even if the bound historical row remains byte-identical. Last-key withdrawal always invalidates. |
| Install INSERT, DELETE or change to package, source, required or desired state, candidate, approved tuple or generation | Invalidate on each transition, including a switch back within the transaction. |
| Profile generation, batch, route, policy or credential change, independent withdrawal, unknown provenance or conflicting facts | Invalidate. Lease heartbeat alone has no such effect. |

Classify the full event set before applying the sole whole exception. Disable
and advance the durable epoch on invalidation, including while disabled.
Whole revoke followed by reopen or restore in one transaction always destroys
old reservations. Only the initial reviewed binding or explicit fresh consent
for the final state can enable a new epoch. Never overwrite an intervening
denial with a stale approval. Validate the latest generation, current install
pointer and recorded cause at use. A terminal flag alone proves no cause.

### Independent withdrawal after whole revocation

Use one withdrawal entry point, the existing super-admin
`POST /api/v1/admin/extension-permissions/:name/revoke`. Extend inventory
to expose the bound alias, deployment UUID, revision (version and sha512),
grant generation, profile generation and decimal epoch even while the grant
is terminal. Require that exact expected tuple for a bound alias withdrawal,
with the single canonical alias key in `keys`. For an independent
policy-only withdrawal (also usable on a public binding), accept an explicit
`cleanupOnly` variant with the same expected tuple and no grant keys. Handle
that variant before interpreting omitted keys as a whole revoke. It disables
only the bound cleanup policy even if the grant is live. Reject missing or stale
preconditions, mixed historical requests and requests targeting a successor.
Require expected grant generation for personal revocations even after
replacement. Never fill in missing expectations from the latest row.

Carry the contract through `PermissionRevokeBody`, controller, inventory types,
session and token clients, `extensions.revoke-permissions` input,
result and error schemas, and `permissions.service.ts`. Preserve existing
scope, step-up and transactional super-admin checks. Update the personal
role fixture and isolation replica helper to pass observed generations.
Cover the web browser-kill caller, which only revokes browser grants, and
generic harness requests as unchanged controls. Under the ordered locks,
branch in `revokeIn` before `ExtensionRevocations.lockLive` or
`RevisionGrants.requireLive`. For a live alias match perform normal key
revocation first under the locked grant, then validate expected policy
and flush change facts at stage 4. Roll back both on CAS failure. Never
take policy before a live mutation. For an exact whole-revoked match with the
original enabled binding, perform only the policy CAS. No grant reactivation,
key restore, second shutdown or live-only lookup. Other ordinary revocations
keep their existing contract. Lower-level grant writers always invalidate
through the same change facts and cannot authorize historical requests.
For pending first-install consent allow the same guarded policy-only CAS
to cancel it. An already disabled policy cannot block ordinary withdrawal
of a live key. In that case verify its observed disabled epoch and grant
generation, revoke normally and return the still-disabled state.

Return HTTP 200 with the actual grant summary, actual withdrawn grant keys
(empty on historical success) and a cleanup result containing `fenced`,
new epoch and `pending`, `drained` or `unknown` drain state. Audit the actor,
token reference when present, reason, exact binding, old and new epoch and
outcome transactionally. Emit invalidation only on commit. Compare every
identity field plus expected policy state under lock. Missing expectations, replay,
stale generation or epoch and zero-row CAS return 409 with a reread-inventory
action and no mutation or successful audit. Never silently retry against new
inventory. Only explicit operator CLI reapproval can restore the policy.

### Credential and route provenance

At approval the kernel reads startup configuration (including resolved file
secrets) and the stored overlay via `deployment-config-store.ts` with the
same precedence and validation as the serving host. Derive a dedicated key
from the deployment keyring using `deriveKey` with a versioned cleanup-only
purpose. Store a private HMAC over a canonical length-delimited encoding of
deployment, plugin, credential sources, access key, secret, session token if
present, signing region, endpoint, bucket and effective transport settings.
Bind keyring key ID and a monotonic PG credential generation to the policy
and each reservation. Keep the tag out of artifacts, inventory, logs and
audit. No caller-supplied version, plain secret digest or process-local
counter establishes agreement.

Serialize approval and activation with the plugin config lock. Recompute
from actual validated inputs at startup and compare the signing snapshot
before reservation and claim. Check generation and epoch against the primary
throughout cleanup. On startup disagreement, missing key or unverifiable
source, deny local admission and commit an independent invalidation before
returning the startup error. A rolled-back acquire cannot carry that fence.
If PG is unavailable keep the replica closed. Require coordinated withdrawal
before activating changed startup files, environment or keyring on any role.
External providers without a verifiable version and activation barrier are
ineligible.

Capture INSERT, UPDATE and DELETE of the plugin's
`extension_deployment_configs` row and its `_deployment` / `kernel` secrets
under the exact `plugin-deployment-config:object-store-s3:` prefix. Include
both old and new selectors. Enqueue an explicit fact from authorized write,
clear and rotation paths even for a no-row clear or shadowed setting. Fold
these facts into the same transaction's invalidation, advancing credential
generation on every affected transaction even when the effective value
returns to A. A→B→A within one transaction still advances. Include secret
rewrap and deletion before a config row exists. Publish after commit and
cancel local holders before exposing changed configuration. Never re-sign
an old reservation with replacement credentials.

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

### Installation locks during reserved DELETE verification

A credential check can wait behind a configuration writer while holding the
installation lock. An exclusive installation lock then blocks the same
owner’s periodic proof reads even if the configuration writer changes
nothing. Separate credential verification from proof refresh as follows.

- The kernel exchange derives the method from the bound upload and checks
  the request against that binding. Only its DELETE on an existing
  reservation with the original policy snapshot uses the shared path.
  Reject unknown methods. Keep POST, omitted methods, initial admission,
  startup, bootstrap and general batch locking on the exclusive path.
- In a new transaction take the installation advisory lock in shared mode,
  then the existing installation row FOR SHARE. Reject a missing row.
  Never upgrade either lock. Keep the remaining ordered locks, including
  the configuration mutex, config and secret rows, grants and policy.
  Re-read authority and credentials after waiting. Commit any required
  credential invalidation independently before reporting a mismatch.
- A compatible installation reader may refresh the proof during a pure
  configuration wait. A queued installation writer can still block readers.
  The proof then lapses and nothing is sent until a later read succeeds
  within the cleanup budget. A refresh grants no right to send.
- Check the original epoch, credential generation, binding and live lease
  again when claiming. Preserve the narrow whole-revocation exception and
  reject earlier independent withdrawal or credential invalidation.
  After claim commit apply the local checks below even if the claim was
  spent. No request or signature may be reused to retry a failed handoff.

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
caches and replica lag. Subscribe before the initial read. Refresh every
50 ms while cleanup is outstanding. Proof expires 100 ms from the start
of the last successful primary check, including query latency. Discard late
results. Share checks only across owners with identical policy bindings.
On notification pause and revalidate. Cancel on independent invalidation,
lost subscription, mismatch, a failed check, the end of the cleanup budget or
loss of profile freshness. A stale proof alone has two outcomes:

- Before the claim is committed no DELETE can be in flight. A stale proof
  pauses the cleanup and sends nothing. Read the primary again within the
  original budget and continue only on a proof that is still live. A slow
  primary or a busy host therefore delays the DELETE instead of leaving the
  upload in the store.
- After the claim is committed a stale proof ends the exchange. The claim is
  spent and never repeated. A claim whose own answer takes 100 ms or longer is
  spent without a DELETE. The claim checks the same authority under locks, so
  a prompt answer counts as proof from the start of the claim.

The maintainer approved this rule on 2026-12-25 (#2537). Before it, a stale
proof ended the cleanup at any time. Schedule checks only while work exists. A missed event
cannot authorize a new send. Recheck after every asynchronous preparation.

Prepare the exact signed request and guarded connection first. Serialize the
final one-use claim with withdrawal using stage 4 and checking the
attempt, binding, cause, deadline and live profile in a short transaction.
Atomically change reserved to spent and record dispatch intent before external
I/O. Commit is the logical dispatch point. An earlier withdrawal prevents the
claim. Unknown commit result burns the attempt. Immediately on confirmation
recheck local cancellation fences, deadline and connection identity and hand
off synchronously with no queue, reconnect, asynchronous signing or extra
resolution. If immediate handoff is unavailable, suppress the send. Hold no
SQL transaction across HTTP. Apply equivalent live-only checks at Create.

Create registration has its own 100 ms evidence. Before Create leaves the host,
a registration that answered late sends nothing. Recheck the credentials and the
connection, then register again. Start no attempt more than five seconds after
the first. A refusal, a policy notice since the first registration, a lost
connection, a cancellation or the end of the operation still ends the upload at
once. Registration only reads under locks, so repeating it changes nothing, and
Create is still sent at most once. The maintainer approved this rule on
2027-01-01 (#2537). Before it, one late registration failed the upload.

A later withdrawal requests cancellation of already admitted I/O. If observed
before handoff, suppress the write. If the notice races handoff, one committed
claim can still produce one physical request after withdrawal commits. Record
claim commit, local handoff, gateway arrival and acknowledgement separately.
This ordering also applies to an already admitted Create. No further work
may use a spent claim. Database commit and physical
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

### HTTP/1.1 connection continuity

Use one guarded HTTP/1.1 connection per reservation, one permitted connect
at Create, no pipelining or automatic replacement. Capture the actual
connected socket object and its close/error state. Check reference equality
at the final write. Disable transparent reconnect, queueing on a busy socket,
automatic retries and dispatch on a different pooled socket. If the client
cannot enforce these constraints refuse the exception. Keep the ordinary
pool and its roughly four-second idle default unchanged.

For this exclusive connection only, set the client idle timeout and maximum
to 70 seconds to cover a 60-second upload and the five-second allowance.
Bound retention by operation and cleanup deadlines. Honor shorter server
limits, Connection close and actual EOF. Never send keepalive requests.
After a valid ID, a lost socket permanently ends exceptional eligibility.
Release its resources and retain the loss reason with the operation. A
healthy authorized upload can still send parts and complete normally.
If subsequently revoked, stop ordinary work, never reconnect or fall back
and emit one unconfirmed outcome. A lost pending Create response leaves
the ID unknown. Cancellation of a healthy upload after socket loss cannot
claim cleanup success.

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
fixed transport, credential or shutdown deadline. Start on the earliest
cancellation, failure or teardown requiring cleanup. The renewable profile
watchdog is a separate live condition. Check `assertFresh()` and its signal
at every continuation and cancel I/O immediately on loss. Healthy renewals
advance the four-second freshness horizon without changing the five-second
deadline. Never freeze that horizon at cancellation or extend the budget on
renewal. The 100 ms primary proof also rolls independently and cannot bridge
a lost profile. Pair monotonic elapsed time with a wall-clock ceiling to cover
suspension. Fail closed on clock
uncertainty. Include PG pool acquisition, verification and handoff. A local
deadline aborts sockets even when a database operation stalls. Fence late
callbacks and let durable intent expire if terminal persistence fails.
Subtract elapsed time before every wait, including policy checks, response parsing, signing and DELETE. Never restart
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
  before claim commit and during DELETE. An earlier fence requires zero
  claims and zero DELETEs. A prior claim allows at most one wire request,
  including a late arrival. Require suppression on observed loss before
  handoff, cancellation of outstanding I/O and no retry. Record uncertainty
  whenever success cannot be established.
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
  state. Verify that an unavailable policy sends nothing: before the claim it
  holds the cleanup until a new read or the end of the budget, after the claim
  it cancels the exchange within the proof lifetime.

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
Create was dispatched, whether an ID was bound, claim and handoff state,
elapsed time and a sanitized HTTP status. Never log keys, upload IDs, URLs,
signatures, credentials, response bodies or raw vendor errors. Missing evidence
and failed cleanup must remain visible independently of caller cancellation.

In acceptance tests, track GET connection release separately from upload cleanup.
Pair successful creates and aborts by exact path and ID inside the gateway.
Set the positive gateway's `keepAliveTimeout` to 70,000 ms before accepting
connections. Check the actual client-facing HTTP/1.1 Create response for
persistent connection semantics and a `Keep-Alive` timeout of at least
70 seconds. Remove upstream hop-by-hop connection headers on this test
response so the gateway advertises its own lifetime. Client settings alone
cannot prove the peer will retain the socket. Require the identical incoming
`req.socket` object. Track extra connection attempts separately from failed
HTTP responses. Gate ID delivery and abort
acknowledgement independently, using isolated deployments or two uploads
under one revocation. Record revoke entry to public rejection and first
cancellation to cleanup terminal on the same role clock per operation.
Only the latter measures the five-second budget. A ten-second observation
after exit establishes neither latency.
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
