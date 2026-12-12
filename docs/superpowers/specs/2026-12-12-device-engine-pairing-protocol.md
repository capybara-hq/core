# Device Engine pairing protocol and storage

Proposed for independent security review · [#1519](https://github.com/capybara-hq/core/issues/1519)
· [Design](2026-12-12-device-engine-pairing-design.md) · [Plan prerequisites](../plans/2026-12-12-device-engine-pairing.md#scope-and-prerequisites)

This refines the first implementation gate at `f9c1f5f45`. It grants no runtime authority.
The broker at `4ebe2fdfc` remains a local candidate. All new components, records and messages
below are proposals. **Neither existing Compose installation path can enable this protocol
today.** Keep the protected routes closed until the evidence below exists.

## 1. Where installation starts

| Existing entry | What it establishes | Proposed boundary |
| --- | --- | --- |
| [First start](../../deploy/README.md#first-start) and [Compose](../../../docker/compose.yaml) | The operator supplies configuration. The one-shot init service repeats migration and bootstrap on subsequent starts and upgrades. | A trusted host provisioner must reserve the installation **before** first start. Init may create tables and reconcile a pending transaction. It cannot mint a first-use credential. |
| [Web setup](../../../packages/kernel/src/admin/setup.controller.ts), [SetupLock and admin creation](../../../packages/kernel/src/admin/setup.service.ts), optional init password file | Setup token possession when configured, serialized creation of an administrator, or an existing account. | None proves host freshness. Keep account setup available without Engine admission. Only an authenticated interactive super admin may later confirm a transition. |
| [Host preparation](../../../docker/isolation-host/setup.sh) and [host overlay](../../../docker/isolation-host/compose.isolation-host.yaml) | A dedicated service, socket, group, stage and image settings. The compose phase can stage configuration and activate it later. Init sees the intended profile without needing an Engine. | Stage while closed. Validate the complete effective graph before activation. Adding the overlay to an enrolled base changes the approved mode and requires drain. A staged or missing overlay cannot downgrade paired mode. |
| [Sandbox ACL](../../../docker/sandbox-proxy/haproxy.cfg) and [isolation guard](../../../packages/kernel/src/extensions/isolated/engine-proxy.ts) | The first denies info. The second projects selected fields and opens separate ordinary and attach connections. | Preserve both filters. Replace every direct business dial with a reservation on a measured socket. The existing owner hash, capacity probe and frontend keepalive cannot supply this proof. |

Database emptiness, bootstrap review hashes, setup tokens, a generated master key, host script
markers and the absence of a guard volume are all reproducible after loss. Never accept any
combination of them as evidence of first creation.

## 2. Minimum additional trust

Support one managed Linux host, one device daemon D and, in paired mode, one dedicated
isolation daemon I. All kernel replicas share this domain. Trust the host OS, honest daemons
with stable distinct IDs, reviewed installation software and guards. A compromised host,
cloned identity, arbitrary privileged kernel code or compromised provisioning root is outside
this model. A host capable of silently restoring running processes with their sockets across a
rollback is unsupported. Require a cold restart and fresh enrollment checks after restore.

Two functions are missing. The following concrete split minimizes privileged components.

1. **An independent provisioning authority** owns a durable, linearizable conditional register
   per deployment lineage across host slots and a signing key outside the application's backup, restore,
   administrator and credential domains. Use an existing infrastructure provisioning service
   if it meets this contract. It must retain issued maxima and tombstones across restore,
   reject rollback and split brain, and stop signing if continuity cannot be proved. Use an
   independently retained append-only issuance journal with a committed head protected from
   truncation. Recover only against that head. A second ordinary database, local file, Valkey
   lease or signed stale snapshot cannot supply this primitive. The authority stores no Engine
   identity, receives no business traffic and performs no multi-host routing.
2. **A small trusted host supervisor** runs outside Compose with one provisioned host credential
   bound to that host and protected against cloning and disk restore. It verifies the approved
   graph, provisions private mounts and listeners, mediates anchor requests and can fence
   services, sockets and workloads even when a kernel has crashed. Use the host provisioning
   channel to pin the authority root and bind this credential before the deployment exists.
   The supervisor owns no plugin-facing endpoint. Integrate with the existing host preparation
   flow only after verifying the installer and service images independently.

### Proposed local admission profile

Keep the independent root off the ordinary request path. Consult it for enrollment, changes
(including recovery and retirement) and every cold start of the supervisor or protected
stores. During one uninterrupted boot only the enrolled host supervisor may authorize
operations and renewals. This avoids requiring users to operate an external signer per
request. Trusted first provisioning still needs the root. No user copies Engine IDs.

- The root conditionally delegates one domain, active head, boot sequence, host key and
  ephemeral supervisor key. Record the outstanding delegation **before** returning it.
  The root cannot activate a competing boot, change assignments, retire the domain or
  report a successful remote freeze until it has a verified surrender or independent
  physical fence. A pending change at the root does not itself stop a partitioned host.
  Return pending to the administrator until §6 completes. Neither expiry nor a new slot
  releases this exclusion.
- Require one OS-enforced supervisor instance, exclusive ownership of all guard admission
  channels and a non-exportable boot key. Use a host-protected monotonic conditional head
  outside disk snapshots for boot sequence, delegated revision, freeze phase and the
  joint normal and drain journal digest. Bind each update to the preceding head. Never sign against a lower,
  missing or conflicting head. Require a mechanism that disables old boot keys and
  listeners before issuing a restart certificate. A PID file or filesystem lock alone
  cannot fence a restored VM. Loss of the supervisor closes guard channels and streams.
  No hot standby, live snapshot restore or concurrent execution of two boot instances.
- At cold start fence prior processes and sockets, verify protected storage continuity
  and reconcile the local head against the independent root. Start with a fresh boot
  sequence and keys. Invalidate old reservations and permits, but carry every unresolved
  journal entry forward across boots. A frozen or incomplete transition may resume
  only in its recorded restricted phase. Never reopen from the last active certificate.
  While the root is offline an intact delegated boot can continue under unchanged policy
  and can always freeze locally. No cold start, new delegation or reassignment can finish.
- Every admission still requires fresh authenticated local authorization and live D and I
  measurements in paired mode. No cached peer result. Loss of local exclusivity, protected
  state, control liveness or any required measurement closes the path. The root cannot
  promise immediate remote revocation during a partition. If that guarantee is required,
  this profile must remain disabled pending a different availability decision.

### Host evidence

The supervisor validates the rendered base, overlay, profiles and overrides against an
approved allowlist, then checks the running graph before opening listeners. Bind the topology
digest to the host slot, mode, allowed role classes, image digests, protocol floor, socket
sources, mount and network policy, ACL digests and approved destinations. Track each replica
incarnation separately. Scaling kernels within that policy requires fresh authenticated
registration. A replacement guard or additional daemon changes the assignment.

Require a direct host listener owned by the expected daemon service for each role. Check
the resolved mount and socket inode, daemon process and service incarnation, peer credentials
on each connected socket, data root and exclusive access policy. The default socket and
`/run/capybara-isolation-engine/engine.sock` are candidates only. Reject unresolved socket
activation, forwarding processes, remote contexts, alternate listeners, mutable relays,
uncontrolled mounts and paths that can bypass the guards. Enforce the policy continuously
through restricted service management and OS access controls. A periodic scan alone leaves
a race. Invalidate reservations on service or policy change. Require revalidation on restart.

Only the appropriate guard holds a business socket. Host administration stays within the
trusted control boundary. Exclude control containers, networks, volumes, credentials and
executions from device-managed resources, including name collisions and foreign exec IDs.
Require positive ownership before operations by opaque handle. Verify every old proxy, raw
provider path and failover exit is fenced. In device-only mode prove the absence of isolation
routes, surviving workloads and configured isolation across **all** roles. Otherwise require
paired mode or refuse. Never infer absence from an unreachable daemon.

## 3. Durable records and custody

| Owner | Durable contents | Access and failure rules |
| --- | --- | --- |
| Independent authority | Lineage, slot history, outstanding delegation, host public key, unique domain, ever-issued flag, monotonic revision, highest reserved generation, phase, transition ID, mode, protocol floor, public manifest digest, evidence digest and retired domains | Atomic compare-and-set on exact previous revision and digest. Every mutation advances revision, including freezes and cancelled preparations. Never recycle generations or slots. |
| Platform PostgreSQL | Singleton deployment row mirroring the signed authority state and a transition row per random transaction ID with expected revision, proposed generation, opaque candidate commitment, approval binding, receipts and status | Platform-only service access. Restrict extension logins. Unique domain/generation and transaction constraints. No external action inside a database transaction. The row cannot override the register. |
| Host supervisor | Host credential, protected boot and phase head, approved service graph, member set and joint normal and drain journal | Private host storage outside Compose. Seal keys to the provisioned host. Recover journal entries only against fresh authoritative state. Rebuild the live inventory under a closed fence. |
| Each guard | Its own signing and transport keys, role assignment commitment, comparison key, accepted public manifest and prepared transaction | Separate restricted persistent stores outside stage, shared volumes and backups available to kernels. Atomic durable replacement before acknowledgement. A missing store blocks service. |
| Each kernel replica | Public trust bundle plus a short-lived role and incarnation scoped mutual TLS credential | Inject at authenticated startup over a private mount. No guard signing key, comparison key, enrollment capability or raw socket. Expire and revoke on fencing. |

For each deployment lineage, the register head contains the revision and a hash of the complete state.
Append the proposed state with its predecessor hash, force it durable, then atomically advance
the independently protected head from the expected predecessor. Sign only the committed
entry. Ignore losing branches. A current read fetches the head, verifies the corresponding
journal entry and binds the caller's fresh nonce to that exact revision. Failure to read
either side or prove continuity denies signing. The signing service must never serve a
restored journal from a cached head. The independent head and host credential are irreducible
infrastructure requirements in this proposal.

### Exactly one preparation and restore detection

At reservation bind the independent head to one transaction ID, predecessor, target generation,
domain, host and ordered role list. Each guard durably seals a canonical private assignment
record with those fields, its key versions, comparison key commitment, identity commitment,
mode, layout and a fresh private random salt. Sign its digest and transaction together.
The authority CAS binds the **ordered role digests**, approval digest where required and
manifest to that single preparation before installation. Device-only binds explicit absence.
Reject another prepared value even for the same transaction and revision. Each durable
installation receipt names that digest and head. Recompute from the actual private records
and verify key possession on restart. Keep mutable admission and spent-ticket state in the
separate protected boot journal. An unchanged assignment digest cannot restore that journal.

A matching pairing revision cannot distinguish an earlier PostgreSQL snapshot with revoked
grants still enabled. Require independently protected database continuity through the last
acknowledged security write, including approval, grant and outbox state. For example, a
trusted storage layer can advance a non-rollbackable authenticated commit head before
acknowledging durability and verify the complete chain on mount. Enforce exclusive mounts
and fence live storage replacement. A database-local sequence or pairing row is insufficient.
Without continuity, quarantine the restored database even at the same revision. Deny old
sessions, grants, approvals, outbox deliveries and queued work. Re-establish administrator
authority independently, reconcile effects, rebuild permissions from trusted records or
fresh reviews and issue new work under the recovered generation. Never replay a restored
queue. Check current authorization and boot fencing at consumption even after a clean restart.

The authority certifies the host and approved manifest digest. The manifest binds distinct
role verification keys and TLS identities, destinations and minimum protocol to the domain
and generation. Verify key possession on independent private channels. Never learn trust
from the endpoint under test. Generate private keys at their owners. Transfer a random
256-bit comparison key from D to I only over their independently authenticated private
channel. Rotate it when re-pairing. Use a common HMAC-SHA-256 input over the domain and
canonical Engine ID for equality. Use separate domain-separated keyed commitments for
role continuity and candidate approval. Never use different role salts for equality.

Keep plaintext IDs, comparison tags and raw probes inside guards. Only an opaque transaction-
specific commitment crosses into protected transition storage. Do not put it, credentials,
proofs or replayable handles in configuration, environment, user-visible responses, audit,
logs, tracing or support bundles. Audit actor, operation, generation, outcome and reason code.

The root revision orders control changes. A separate active manifest revision remains
fixed for the life of a delegation. Staging a new transaction advances the control head
without silently rewriting the delegated manifest. Every guard and replica must match
the latter exactly. A local freeze can only narrow the delegation.

## 4. Creation and commit

1. The trusted provisioning system allocates a previously unused host slot from its own
   inventory. The root tracks the deployment lineage independently of host names, disks and
   slot IDs. Bind a replacement to its predecessor and retire the old delegation under §6
   before authorizing another host. Require independent provisioning evidence that a new
   slot has no prior lineage or inherited deployment resources. Unknown provenance blocks
   creation. A new project name, replacement machine or restored data cannot claim virgin
   status. For a genuinely new lineage the authority
   atomically consumes the virgin state, records the domain and first reserved generation,
   and issues a signed, expiring creation capability bound to host key, layout, mode,
   transaction and nonce. Present it via the private host channel with proof of possession.
   The authority records redemption once. Concurrent starts can only observe or resume the
   same transaction. No ID entry or super admin interaction on this proven fresh path.
2. The supervisor starts only closed listeners and provisions the guards. Each guard measures
   its own daemon and exchanges authenticated evidence as in §5. Require distinct identities
   in paired mode. Bind each prepared receipt to its role, keys, transaction, generation,
   layout and private candidate commitment. Each required guard signs the ordered receipt set.
   Device-only requires the supervisor's positive absence evidence in place of I.
3. Serialize platform transitions with a deployment lock outside transactions. Persist intent
   and outbox work together. Use the transaction ID and step as the external idempotency key.
   Record each verified receipt transactionally. Compare-and-set the authority to committed
   but closed after all preparations match. Install the same manifest in all required stores,
   collect durable acknowledgements and verify the actual graph again. Only then conditionally
   advance the authority to active and mirror its signed receipt in PostgreSQL.
4. Before normal admission obtain the exclusive boot delegation and complete guarded
   startup under a startup-only gate. Preparation probes are private control traffic.
   They cannot issue launch or cleanup permits. Require exact agreement at admission. A crash between any writes leaves mismatching
   participants closed. Read back an uncertain external result by transaction ID before
   continuing. Resume only an authenticated, identical pending operation. A replay must return
   the recorded outcome without repeating enrollment. Burn abandoned generations. Never
   repair an old active snapshot by automatically copying a newer record over it.

## 5. Logical requests and Engine operations

Use mutually authenticated TLS with distinct client, server and peer roles. Restrict peer
traffic to private Unix sockets. Use length-delimited deterministic CBOR with a fixed schema,
a 16 KiB control frame limit and Ed25519 signatures over protocol, message type and canonical
payload. Reject unknown versions, duplicate fields, noncanonical encoding and unexpected
roles. Use fresh 256-bit nonces, SHA-256 digests and a TLS exporter binding on the actual
kernel connection. Disable early data and cross-request reuse. All steps share the caller's
bounded acquisition deadline measured locally. A signed timestamp alone cannot establish
freshness.

### Parent admission and the ACL

Before dialing, check current grant, epoch, realm, destination, limits and configuration.
Bind a parent nonce to the authenticated kernel incarnation, TLS exporter, owner, domain,
boot, revision, role, generation, destination, deadline and canonical logical request digest.
Cover method, versioned target, exact query, security-relevant headers, body length and hash
and upgrade intent. Authenticate the owner independently of an owner header.

Before any kernel business bytes, the ingress obtains a live proof as below for the parent.
The kernel verifies the root delegation, fresh supervisor signature and required guard
signatures, then rechecks live grants. Route the logical request through the existing private
HAProxy ACL. At its return socket verify a one-use correlation handle, recompute the same
logical digest after stripping only specified transport fields and reject ambiguity,
mutation, extra requests and injected internal headers. Denial cancels the reservation.
Do not expose new methods, inspect, start, raw info or control routes through either ACL.

For a byte-equivalent direct device operation, use the parent reservation once on the same
measured socket after the ACL check. For a compound isolation request consume the parent
only as authorization to enter a closed guard state machine. Close its probe sockets.
The returned logical request cannot be sent to the daemon as a substitute for its children.
A local budget response needs no daemon write. Keep the parent's authenticated channel,
revocation fence and lifetime attached to every dependent operation.

### Closed set of children

Follow [engine-proxy.ts](../../../packages/kernel/src/extensions/isolated/engine-proxy.ts).
Each row is a permitted derivation inside the trusted guard. No kernel or plugin can supply
a child template, arbitrary path, mount, target or next sequence number.

| Parent | Permitted steps in order |
| --- | --- |
| Launch (lines 184–231) | Reserve capacity, stage and verify binds, reconstruct the restricted container from approved image, class, mounts, incarnation and owner. Bind the exact rebuilt create body. Only a validated 201 with a valid ID and no warnings permits a separately proved start for that ID after verifying binds again. |
| Removal (lines 428–451) | Resolve ID to name by inspect if needed. Acquire the name lock and inspect again under it. Only the locked result selects the immutable DELETE ID. Preserve terminal-only versus owner-checked forced removal, exact query and vault cleanup rules. |
| Attach (lines 589–629) | Inspect the immutable ID, verify owner, then bind a separate attach to that ID and exact query. Check the 101 and TCP upgrade before releasing bytes. Count the tunnel until both ends close. |
| Reads | Bind projected info, pinned image inspect and filtered terminal listing individually. Sanitize non-success responses. A measurement never doubles as a returned info response. |
| Abandoned launch | Cancel normal children. Only a supervisor-issued cleanup parent linked to the failed launch, recorded owner and validated created ID may run the restricted discard DELETE. If proof fails, retain the vault and reconcile later. During freeze require §6 drain authority. |
| Guard startup (lines 642–654) | The supervisor issues a boot-only internal parent for capacity info when needed and the exact startup inventory query. Recover vaults before opening ingress. Enable private local probe handlers first on both guards, without recursively starting inventory or requiring a kernel caller. |

For each child authenticate the parent digest, monotonically increasing sequence, previous
validated result digest, owner, allowed transition, derived exact wire request digest,
deadline, generation and boot. The guard maintains one next step under a parent lock.
Reject gaps, replay, cross-parent substitution and execution after cancellation. Consume
each sequence and reservation once. A failed or uncertain step terminates that chain.
Independent maintenance parents are narrowly typed, issued once and cannot authorize a
normal launch. Internal operations never add a route to the frontend ACL.

### Proof and dispatch for every physical operation

1. Reserve a **new direct socket for each child**. Use the same proof procedure for parent
   readiness. Check direct peer ownership, liveness and bounded, fully framed versioned info
   on that socket. Require one valid canonical ID and a reusable connection. Reject ambiguous
   JSON, trailing bytes, EOF or redial. In paired mode the opposite guard measures on its
   own fresh socket for this nonce, with bounded non-recursive probe capacity. Check stored
   assignments, pins and unequal common-key tags privately. Keep both sessions live.
2. Bind the operation transcript, proof nonce, both socket reservations in paired mode,
   supervisor graph evidence and exact delegated boot to signed role endorsements. Verify
   them at the consuming guard and supervisor. The kernel verifies parent endorsements.
   No child inherits a previous probe. Keep private details off the kernel channel.
3. Under the guard dispatch lock obtain the final asynchronous single-use authorization from
   the unique supervisor. Under its serialized gate the supervisor checks phase and boot,
   refuses normal issuance once freezing begins and durably records the pending operation
   as specified below **before signing or releasing** a normal permit. Register parent
   reservations and active streams separately.
4. After the **last await**, synchronously recheck the local freeze latch, permit, boot,
   nonce, parent and sequence, owner, grant and cancellation fences, deadlines, peer and
   socket liveness, and immutable request bytes. Reject on any mismatch. With no yield,
   callbacks or further asynchronous preparation, consume the reservation, transfer its
   count to in-flight and enqueue the first write on that exact socket under the same lock.
   This is the guard dispatch linearization point. Never reconnect, retry or redispatch.
   Uncertain writes stay counted. Freeze intents racing a previously issued permit must
   wait for the guard barrier in §6 before claiming a completed fence.
5. Enforce response limits, projection and backpressure. Only validated device exec-start
   can expose a duplex to the device client. Renew live supervisor and required peer proofs
   within the stricter of the grant freshness window and operation lease. Close on loss,
   expiry or revocation. Release capacity once, after close and effect reconciliation.
   Any reconnect needs a new parent and fresh measurements.

### Normal permit crash boundary

Under the same gate as freeze, append a unique pending record containing the operation ID,
domain, generation, boot, guard, parent and sequence, exact request digest, owner and
reconciliation target (for create, the reserved name and incarnation). Flush the record
durably, then CAS the protected local head to its digest and sequence from the expected
active predecessor. Only a confirmed advance permits signing. Bind the permit to that
committed entry. On failure or ambiguous CAS issue nothing and read back the protected
head before proceeding. A committed entry counts even if the supervisor died before
delivering the permit. Never reissue it.

Keep the entry outstanding through dispatch. Moving its count from reserved to in-flight
does not erase the durable obligation. Append and protect the terminal outcome by the
same durable head advance before decrementing the outstanding count. Require positive
evidence of non-dispatch or a verified result with any resulting workload recorded for
inventory. Lost replies, socket closure and permit expiry prove neither. An uncertain
terminal commit leaves the entry counted until verified against the head.

After a supervisor crash, reconstruct outstanding work from the authenticated journal
before normal admission or barrier certification. Missing or inconsistent history keeps
the gate closed. Fence old writers and use freshly proved restricted inventory reads to
reconcile effects under the old assignment. Never replay a request to discover its result.
An empty scan while a write may still complete is inconclusive. Require evidence that
the daemon has settled the operation and correlate any created resource with the recorded
owner, name and incarnation. Without conclusive evidence retain the obligation and stay
closed.

## 6. Fencing, replacement and recovery

Reserve the next generation and unique transition at the authority before requesting
consent. While pending, only the old assignments can serve, and only if still fully proven.
Bind the pending record to the active manifest. A new reservation cannot reactivate blocked
assignments. On cancellation, consume the transaction and invalidate its approvals.
Cancellation after freezing leaves the domain closed.

Before confirmation, privately measure candidates in quarantine with no business ingress.
Bind single-use interactive super admin consent to the exact transition, prior revision,
proposed generation, mode, layout, ordered role keys and keyed candidate commitments.
Authenticate the actor again at commit. Reject org, plugin, setup-token and unattended
approval. Show role and impact without identifiers. Do not let a restored approval authorize
a different transition.

### Two barriers and irreversible drain closure

1. **Freeze normal admission.** Record change intent at the root when reachable. The
   supervisor can also initiate an emergency freeze without it. Under the serialized
   admission gate stop membership, normal permits and renewals, seal the exact member
   list and CAS the protected local head from active to freezing. Release the gate before
   waiting for any guard. Deliver a latched stop to each guard, cancel pending handles,
   close streams and cross every dispatch lock. A stop can latch during an asynchronous
   permit read. A write that won the race remains counted, including partial writes.
   Reconcile issued, cancelled, dispatched and uncertain entries against each guard,
   including normal obligations from earlier boots. Carry any discovered workloads into
   the sealed drain inventory. Unknown effects block sealing that inventory.
   No new normal write can linearize after the last lock barrier. A missing member
   requires positive physical fencing. The durable frozen receipt after that barrier
   linearizes completion of the normal freeze. It does not certify zero workloads.
2. **Restricted drain.** Only after the first barrier CAS to draining with a sealed finite
   inventory of old workloads and permitted cleanup steps. Bind each ticket to a unique
   transaction, barrier nonce, old assignment, boot, guard, workload, step and sequence.
   Before issuing a final drain permit, CAS that exact ticket from unspent to spent and
   outstanding under the protected head while still draining. Require the same live
   measurements and synchronous dispatch checks as §5. No new launches. Never reissue
   on lost acknowledgement or restart. Reconcile an uncertain effect by independently
   verified inventory. If further cleanup is necessary require a separately authorized
   transition with fresh evidence. An unknown journal blocks recovery.
3. **Seal and count.** Under the same admission gate CAS draining to drain-closed,
   irrevocably invalidating all unspent tickets and stopping issuance and renewal.
   After closure latch both paths shut and cross **all** dispatch locks again, including
   cleanup and startup. Reject late replies and reconcile every outstanding permit and
   effect across all boots. Require the protected journal to show no pending normal or
   drain entry and the reconciled inventory to show no surviving workload before signing
   zero counts. Reboot cannot revert drain-closed to draining.
   After collecting the receipts below, the root records the signed final barrier and
   surrender by CAS before any replacement delegation. No issuance lock is held while waiting for a guard lock.

Require the following signed receipts over the same final head, fresh barrier nonce,
transaction, old generation and sealed member set.

| Signer | Required evidence |
| --- | --- |
| Supervisor | Admission to membership closed, exact registered and observed process sets reconciled, old listeners and restart paths fenced, disconnected members terminated or physically isolated, no surviving access through old credentials or images |
| Each old guard or trusted host fence | Dispatch lock crossed, zero pending sockets, active streams and in-flight operations, uncertain effects accounted for, old socket access revoked before reassignment |
| Kernel roles and workload owners | No outstanding launches, queued old-generation work fenced, device holders and isolation lanes reconciled with actual inventory, including sandbox sidecars, restartable containers and orphan processes |

Preserve device files and provider binding. [SandboxService](../../../packages/kernel/src/sandbox/sandbox.service.ts) fences
individual lifecycle calls. Its leases and empty database results cannot prove host drain.
If a member cannot respond, require independent host evidence of process termination,
disabled restart and inaccessible sockets plus reconciled workload inventory. If the old
host is unreachable, require trusted infrastructure isolation evidence covering compute,
storage and network reactivation. Otherwise remain blocked. Never treat elapsed time as proof.

Immediately before conditional commit, remeasure candidates under the barrier and compare
the approved commitments. Any change invalidates consent. Require fresh confirmation and
receipts. Keep the barrier through §4 activation. All live and potentially returning routes
across generations must remain disjoint. Reject incompatible kernels, proxies and rollback
images even with valid old signatures. Use a closed maintenance window if necessary.

- **Transient loss** permits fresh proofs only under unchanged matching durable state.
- **Missing or stale stores** require supervised recovery, verified drain and a generation
  above every reservation, including aborted ones. No automatic first use.
- **Lost authority head** prevents same-domain recovery until the highest issued state is
  independently restored and verified. Super admin consent cannot prove monotonicity.
  Without that evidence, require proven complete isolation of the old deployment and explicit
  authorization to provision an independent domain with new roots, keys and identities.
  Never reset the old counter. Missing isolation evidence keeps both paths closed.

## 7. Independent review gate

Extend the [fake matrix](../plans/2026-12-12-device-engine-pairing.md#fake-acceptance-matrix)
with a conditional register fake, host supervisor fake and fault barriers at each durable
write, final local permit read and dispatch lock. Restore every combination of application stores
against a newer head. Simulate a missing head, reused host slot, forged receipt, dead peer,
hidden route, stale approval, swapped candidate, disconnected issuer and old image restart.
Assert no second creation, no lower generation, no premature fence receipt, no business bytes
before proof and no daemon write on a substituted socket. Verify one successful enrollment,
one measured operation per serial and one release per reservation. Test both modes and
both initiating roles where enabled. No real Engine is required for these tests.

| Additional negative case | Observable refusal |
| --- | --- |
| ACL body mutation, forged start, repeated sequence, swapped inspect result, direct startup inventory from a kernel | Zero unauthorized daemon writes. Each legitimate create, start, inspect, delete, attach and boot read has its own measured serial and single consumption. |
| Same revision with altered guard secret, second preparation or restored PG granting revoked access | Reject mismatched private digest or conflicting CAS. Without database continuity no resumed permission, approval, queue delivery or deployment activation. |
| Replacement on a new slot while the old host is partitioned, duplicate supervisor or restored boot key | No second delegation, successful remote freeze or replacement activation. |
| Root unreachable during uninterrupted boot, then peer loss or cold restart | Only the intact delegated boot with both live measurements may operate in paired mode. Missing peer or restart yields zero admission. |
| Pause after final permit read, then latch freeze, revoke or close socket | No first write after latch. A write already queued remains counted through reconciliation. No premature zero receipt. |
| Persist a normal create permit, observe the fake Engine accept the write, withhold its reply and crash the supervisor. Restart with empty reservations and delay visibility of the created container. | Exactly one create write across boots. The old permit is invalid, its pending effect remains counted and an early empty scan yields no signed zero receipt. Reveal the matching container, verify durable reconciliation and inclusion in restricted drain. Only after cleanup, drain closure, the final lock barrier and verified empty inventory may the supervisor sign zero. |
| Crash after drain spend, replay after restart, race late cleanup with drain-closed | No second dispatch, no reopened ticket and no final receipt until both barriers and the final inventory agree. |

### Implementation boundary

The existing code supports immediate work on fake transcripts, canonical request and child
validation, ACL regression tests, barrier scheduling and failure injection. Keep these
behind closed admission. They require no external signer or production access.

Independent security and operations decisions remain on the provisioning root, host-bound
credentials, enforceable single-supervisor control, protected local and database continuity,
physical fencing and acceptance of delayed remote revocation during a partition. Confirm
that the intended installer can supply all of them automatically before promising ordinary
Compose availability. If it cannot, keep the mode closed. No fallback to an unprotected
local service or silent introduction of per-request external signing. Multi-host management
and provider migration remain outside this proposal.

## AGENTS.md rules touched

- Sandboxes and device access retain provider binding, consent, command review, abort and
  existing network limits. Publish no socket proxy.
- Extensions and plugins retain reviewed realm grants and fail closed on isolation loss.
- Platform-only configuration, human security consent, transactional outbox, deployment
  locks outside transactions and immutable migrations govern the proposed authority mirror.
- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
