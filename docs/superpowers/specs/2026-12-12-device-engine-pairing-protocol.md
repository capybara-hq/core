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
   per provisioned host slot and a signing key outside the application's backup, restore,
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

This choice adds an online infrastructure dependency. The authority signs a fresh read for
each admission and liveness renewal. Loss of that path stops service. No separate identity
registry, shared plugin secret or external service holding Engine sockets is needed.
Unmanaged Compose, including a plain first start on an existing machine, lacks these
guarantees. Do not silently enroll it. A future local hardware implementation would need
equivalent first-issuance, non-cloning, reset detection and rollback semantics.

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
| Independent authority | Slot, host public key, unique domain, ever-issued flag, monotonic revision, highest reserved generation, phase, transition ID, mode, protocol floor, public manifest digest, evidence digest and retired domains | Atomic compare-and-set on exact previous revision and digest. Every mutation advances revision, including freezes and cancelled preparations. Never recycle generations or slots. |
| Platform PostgreSQL | Singleton deployment row mirroring the signed authority state and a transition row per random transaction ID with expected revision, proposed generation, opaque candidate commitment, approval binding, receipts and status | Platform-only service access. Restrict extension logins. Unique domain/generation and transaction constraints. No external action inside a database transaction. The row cannot override the register. |
| Host supervisor | Host credential, approved service graph, registered process incarnations and transition journal | Private host storage outside Compose. Seal keys to the provisioned host. Recover journal entries only against fresh authoritative state. Rebuild the live inventory under a closed fence. |
| Each guard | Its own signing and transport keys, role assignment commitment, comparison key, accepted public manifest and prepared transaction | Separate restricted persistent stores outside stage, shared volumes and backups available to kernels. Atomic durable replacement before acknowledgement. A missing store blocks service. |
| Each kernel replica | Public trust bundle plus a short-lived role and incarnation scoped mutual TLS credential | Inject at authenticated startup over a private mount. No guard signing key, comparison key, enrollment capability or raw socket. Expire and revoke on fencing. |

For each slot, the register head contains the revision and a hash of the complete state.
Append the proposed state with its predecessor hash, force it durable, then atomically advance
the independently protected head from the expected predecessor. Sign only the committed
entry. Ignore losing branches. A current read fetches the head, verifies the corresponding
journal entry and binds the caller's fresh nonce to that exact revision. Failure to read
either side or prove continuity denies signing. The signing service must never serve a
restored journal from a cached head. The independent head and host credential are irreducible
infrastructure requirements in this proposal.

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

## 4. Creation and commit

1. The trusted provisioning system allocates a previously unused host slot from its own
   inventory. A caller cannot select a new name to bypass a used slot. The authority
   atomically consumes the virgin state, records the domain and first reserved generation,
   and issues a signed, expiring creation capability bound to host key, layout, mode,
   transaction and nonce. Present it via the private host channel with proof of possession.
   The authority records redemption once. Concurrent starts can only observe or resume the
   same transaction. No ID entry or super admin interaction on this proven fresh path.
2. The supervisor starts only closed listeners and provisions the guards. Each guard measures
   its own daemon and exchanges authenticated evidence as in §5. Require distinct identities
   in paired mode. Bind each prepared receipt to its role, keys, transaction, generation,
   layout and private candidate commitment. Both sign the same ordered set of receipts.
   Device-only requires the supervisor's positive absence evidence in place of I.
3. Serialize platform transitions with a deployment lock outside transactions. Persist intent
   and outbox work together. Use the transaction ID and step as the external idempotency key.
   Record each verified receipt transactionally. Compare-and-set the authority to committed
   but closed after all preparations match. Install the same manifest in all required stores,
   collect durable acknowledgements and verify the actual graph again. Only then conditionally
   advance the authority to active and mirror its signed receipt in PostgreSQL.
4. Require exact agreement at admission. A crash between any writes leaves mismatching
   participants closed. Read back an uncertain external result by transaction ID before
   continuing. Resume only an authenticated, identical pending operation. A replay must return
   the recorded outcome without repeating enrollment. Burn abandoned generations. Never
   repair an old active snapshot by automatically copying a newer record over it.

## 5. One business operation

Use mutually authenticated TLS with distinct client, server and peer roles. Restrict peer
traffic to private Unix sockets. Use length-delimited deterministic CBOR with a fixed schema,
a 16 KiB control frame limit and Ed25519 signatures over protocol, message type and canonical
payload. Reject unknown versions, duplicate fields, noncanonical encoding and unexpected
roles. Use fresh 256-bit nonces, SHA-256 digests and a TLS exporter binding on the actual
kernel connection. Disable early data and cross-request reuse. All steps share the caller's
bounded acquisition deadline measured locally. A signed timestamp alone cannot establish
freshness.

1. **Challenge.** Before dialing, enforce current grant, epoch, realm, destination, operation,
   limits and local configuration. On authenticated ingress bind the nonce and channel to
   domain, generation, revision, mode, destination, caller incarnation, operation digest and
   deadline. Include method, versioned target, canonical query, allowed headers, body length
   and digest, and expected upgrade in the operation digest. No business bytes yet.
2. **Measure.** The target guard reserves one direct socket. In paired mode obtain a fresh
   peer measurement on the other guard's own socket for this challenge. Peer requests do
   local measurement only, with reserved bounded capacity to avoid recursion. Check liveness
   and read bounded, fully framed versioned info. Require a unique valid ID, no trailing
   bytes and a reusable socket. Reject ambiguous JSON, connection close or redial. Check
   stored assignments and any additional pin. Exchange tags only on the peer channel.
3. **Ready.** Obtain a nonce-bound signed active read from the authority via the supervisor.
   Bind the supervisor's fresh graph evidence, authority receipt, challenge and random
   reservation handle to the same transcript. Each required guard signs the transcript
   after checking both assignments and inequality, or positive absence for device-only.
   Keep the measured sockets and peer session live. The kernel verifies the authority,
   supervisor and required role signatures against provisioned keys and exact pending
   challenge, then rechecks live grants before sending the request on that channel.
4. **Dispatch.** Route through the existing private ACL and back to the same guard. Use a
   one-use internal handle tied to the reservation. Reject injected fields, changed bodies,
   ambiguous framing and extra requests. Strip all control fields. Under a local dispatch
   lock shared with freeze, verify current health and obtain a final fresh active read bound
   to a new nonce and this reservation. Consume once and write only on the original measured
   socket. No retry or proxy redispatch. A freeze racing this read must account for every
   already authorized operation before declaring the domain fenced.
5. **Finish.** Preserve response limits and projection, including failures. Only the approved
   exec-start 101 reaches the device client. Internal isolation attach uses the same proof.
   Apply to inventory, capacity, startup and cleanup too. Close on cancellation, revocation,
   peer loss or failed liveness renewal. Bound renewal intervals and expiry by the stricter
   of the grant freshness window and operation lease. Require fresh nonce-bound authority
   and peer evidence at renewal. Release resources exactly once. A new request or reconnect
   starts at step 1. Record uncertain effects for reconciliation without blind replay.

## 6. Fencing, replacement and recovery

Reserve the next generation and unique transition at the authority before requesting
consent. While pending, only the old assignments can serve, and only if still fully proven.
Bind the pending record to the active manifest. A new reservation cannot reactivate blocked
assignments. On cancellation, consume the transaction and invalidate its approvals.

Before confirmation, privately measure candidates in quarantine with no business ingress.
Bind single-use interactive super admin consent to the exact transition, prior revision,
proposed generation, mode, layout, ordered role keys and keyed candidate commitments.
Authenticate the actor again at commit. Reject org, plugin, setup-token and unattended
approval. Show role and impact without identifiers. Do not let a restored approval authorize
a different transition.

Freeze the authority first. Refuse new normal reservations, cancel pending handles, close
101s and quiesce all issuers. A freeze is a request to stop. Completion requires the
following signed receipts over a fresh barrier nonce, transaction, old generation and
registered member set.

| Signer | Required evidence |
| --- | --- |
| Supervisor | Admission to membership closed, exact registered and observed process sets reconciled, old listeners and restart paths fenced, disconnected members terminated or physically isolated, no surviving access through old credentials or images |
| Each old guard or trusted host fence | Dispatch lock crossed, zero pending sockets, active streams and in-flight operations, uncertain effects accounted for, old socket access revoked before reassignment |
| Kernel roles and workload owners | No outstanding launches, queued old-generation work fenced, device holders and isolation lanes reconciled with actual inventory, including sandbox sidecars, restartable containers and orphan processes |

Use a separate drain-only phase for verified stop and cleanup of recorded old workloads.
Authorize only that finite inventory under the frozen transition with the same dual proofs,
using a signed drain authorization in place of the normal active read. Bind it to one
allowed cleanup operation, old assignment, barrier nonce and workload. Reject unrelated
operations, especially new launches. Then close that path and collect final zero counts. Preserve device files and provider
binding. [SandboxService](../../../packages/kernel/src/sandbox/sandbox.service.ts) fences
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
write, final active read and dispatch lock. Restore every combination of application stores
against a newer head. Simulate a missing head, reused host slot, forged receipt, dead peer,
hidden route, stale approval, swapped candidate, disconnected issuer and old image restart.
Assert no second creation, no lower generation, no premature fence receipt, no business bytes
before proof and no daemon write on a substituted socket. Verify one successful enrollment,
one measured operation per serial and one release per reservation. Test both modes and
both initiating roles where enabled. No real Engine is required for these tests.

Independent review must accept the provisioning root and its availability cost, validate
host enforcement and drain coverage, and review the wire encoding, key custody and crash
protocol before implementation. A fake pass cannot establish any real host capability.
Multi-host management and provider migration remain outside this proposal.

## AGENTS.md rules touched

- Sandboxes and device access retain provider binding, consent, command review, abort and
  existing network limits. Publish no socket proxy.
- Extensions and plugins retain reviewed realm grants and fail closed on isolation loss.
- Platform-only configuration, human security consent, transactional outbox, deployment
  locks outside transactions and immutable migrations govern the proposed authority mirror.
- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
