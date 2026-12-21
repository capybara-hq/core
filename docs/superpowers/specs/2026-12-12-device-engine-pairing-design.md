# Device Engine pairing for single-host Compose

Draft for independent security review · [#1519](https://github.com/capybara-hq/core/issues/1519) · 3.1c PR2 · [Implementation plan](../plans/2026-12-12-device-engine-pairing.md)

## 2026-12-21 amendment for a shared runsc Engine

[Runtime and deployment §4.3](2026-12-21-kubernetes-isolation-backend-design.md#43-pairing-with-device-docker)
amends the distinct-daemon requirement below and the
[production transport peer probe](2026-12-19-docker-production-transport-design.md).
The dedicated userns layout remains the default. The opt-in single-host overlay points both
guards at one Linux Engine. It keeps the two ACLs, caller authorization, private probe socket,
key ownership, separate resource namespaces and all device enforcement. Only the two guards
mount the Engine socket. Sharing does not authorize a second daemon, a different deployment,
unverified routing or a fallback runtime.

Every paired attest measures D over its business connection and I over a fresh socket. Both use
the strict Engine info parser. The Engine tag and enrollment remain unchanged. The device guard
sends the same 32-byte nonce and receives the same 64-byte tag and key confirmation. A userns
guard keeps the original confirmation. A runsc guard first rechecks the extension runtime
requirements, then appends the ASCII bytes `cap extension runsc v1` to the confirmation input
after the nonce and tag. The guard takes its profile from the same startup setting as its
container builder. A caller cannot select a profile through the probe.

- Different authenticated tags retain the distinct-peer path.
- Equal tags require the runsc confirmation and an independent check of the extension runsc
  requirements on D, including a path registration with exactly `["--oci-seccomp"]`, no SELinux
  labelling and all cgroup controllers. The shared admission rule below governs AppArmor. All other device checks still apply.
  Registration alone never authorizes a userns guard to share. A stale nonce or wrong key refuses.
- The shared answer has `mode: "paired"`, `peerDistinct: false` and `peerSharedRunsc: true`.
  The kernel requires the explicit shared proof and forced runsc placement. The device guard
  continues to require runsc on both sandbox and egress creates. The extension guard pins
  runsc and verifies the created container before starting it. Pairing still records D's tag,
  deployment, mode and generation under the existing enrollment rules.

If a device-only deployment owes a stop on a running runc instance when another dispatch
automatically raises its pairing to shared runsc, the private stop route verifies the current
Engine under the shared runsc rule. It separately checks the historical container, including its
original runtime, full ID, allocation labels and limits, before sending the exact owed kill tags.
The route cannot create, start or unpause a container, publish an endpoint or execute other work.

The original design below describes the dedicated layout. Real host qualification of the
shared layout belongs to E4.

## 2026-12-22 amendment for AppArmor on a shared runsc Engine

The daemon reports whether AppArmor is available. That fact alone cannot attest
enforcement inside gVisor. The [qualified runsc source](https://github.com/google/gvisor/blob/release-20261221.0/runsc/specutils/specutils.go#L188-L191)
logs and ignores the OCI AppArmor profile. A host without AppArmor loses any
host-side protection it would otherwise supply. The maintainer accepts this
difference only for the authenticated shared runsc placement. Keep any existing
host policy active. No installer disables an LSM or requests an unconfined profile.

| Current placement | AppArmor absent |
| --- | --- |
| Device only, even with runsc installed | Refuse |
| Distinct Engines, including a dedicated userns Engine | Refuse |
| Unknown or inconsistent peer, missing runtime proof or any runc work placement | Refuse |
| Same authenticated Engine, paired, forced runsc for extension, device and egress | Eligible only after all checks below |

1. Always measure the real AppArmor fact. Tighten the answer parser before any
   boolean coercion. Require an explicit boolean `apparmor` field even if every
   shared proof is valid. Missing, null, string and numeric values are invalid.
   Keep the existing omission of `peerDistinct` in device-only answers. Keep the minimum Docker version, builtin seccomp, cgroup
   v2 and all existing ACL, caller, tag, enrollment, lease and image requirements.
   Never synthesize a positive fact or infer the exception from OS or runtime registration.
2. Before the device guard marks a connection attested, verify the fresh shared-runsc
   peer proof described above, including the independent runtime checks on D and I.
   Without AppArmor require paired mode, successful shared proof and runsc on D.
   Refuse a missing or failed proof before allowing business traffic, including pulls.
   Preserve the existing refusal of nonempty SELinux labels, missing controllers,
   changed runtime arguments and any alternate container runtime on creation.
3. The kernel independently requires a paired runsc placement, paired measured mode,
   explicit `peerDistinct: false`, `peerSharedRunsc: true` and `runsc: true` before
   accepting `apparmor: false`. Only the guard derives the shared proof. Recheck on
   every business attest, including automatic enrollment, reconnect and stop routing. Keep the old
   pull-only exception for missing images after all non-image checks pass.
4. Manual enrollment measures identity without a workload placement. It never
   authorizes business traffic. For an explicit negative AppArmor fact, the CLI
   and the pairing write boundary must validate the measured answer against a
   fixed minimum of paired mode and forced runsc using the same shared proof
   predicate as step 3. This minimum comes from this policy, never from a caller
   flag or the measured mode. Require builtin seccomp, cgroup v2, matching
   deployment, a production source and the existing enrollment checks. A failed
   measurement invalidates any earlier candidate. Require a fresh measurement
   for the confirmed write and reject a changed Engine or proof. On failure
   neither insert nor update the pairing or advance its generation. A later
   business call must still check its actual placement on its own connection.
5. The exception grants no new operations. Verify each workload's actual runtime
   before starting or reusing it, including the egress proxy. Preserve exact historical
   stop proof for already owed cleanup as described above. No historical runtime
   authorizes new work. An old guard or kernel that still requires AppArmor may
   reject this deployment during rollout. Never retry through another runtime.
6. Report the actual fact in the CLI. Explain the shared requirement without claiming
   readiness from local OS checks. No global opt-out, additional permission, new
   attestation field or change to Docker-only enrollment is introduced.

## 1. Decision and scope

A device request can manage containers. Sending it to an Engine that runs isolated extensions
would break the isolation boundary. Before releasing any business request, prove which daemon
will receive it and, whenever isolation is enabled, measure **both** daemons online. Require
distinct identities and continuity with the approved role assignments. Refuse on uncertainty.

This design fills the backend proof gap in [brokered egress](../plans/2026-12-11-brokered-egress-upgrades.md).
Section 6 at `48a65bfc8` defines the proposed client boundary. `4ebe2fdfc` is a **local candidate
only**. Its fake transport, operation inventory and deadline tests establish no shipped support
or Compose acceptance. Reconcile with the reviewed broker before integrating. Provider migration,
removing `rawEgress` and enabling other topologies require separate review.

### Supported domain

Include every endpoint any replica, role, outstanding stream, failover route or surviving
workload can use. Let D and I be the device and isolation Engine identities reachable in this
domain. Require D ∩ I = ∅ across all live generations. A machine with device X and isolation Y
can pass a local check even though a second machine runs isolation on X.

Version one admits only the trusted, closed, single-host Compose layout below.

- Allow multiple api, worker and gateway replicas sharing one deployment authority. All names
  for a role resolve through one authenticated guard and one fixed local daemon for that role.
  Allow one device daemon and either zero or one dedicated isolation daemon. Reject additional
  routes, ambiguous aliases, alternate sockets, remote Engines and multi-host scheduling.
- The trusted installer validates the effective service, mount, network and replica graph
  including overrides, pins the guard images and binds the layout to the deployment. Enforce
  exclusivity at runtime through private mounts, authenticated listeners and fencing. A front
  proxy may scale only if every copy has the same sole guarded exit. Otherwise refuse scaling.
  Reject forwarding sockets, per-request routing and fallback targets without proof of direct
  daemon affinity. A stable URL, socket path, host name or successful health check proves none
  of these properties.
- Trust the installer, host OS, deployment authority, reviewed guards, ACL proxies and honest
  daemons with stable unique identities. Require exclusive direct sockets supplied by that
  trusted installation. An arbitrary Compose file or an opaque socket cannot establish this
  invariant by probing. Refuse unsupported installations. A compromised host, lying daemon,
  copied daemon identity or arbitrary code with kernel privileges lies outside the guarantee.
  Existing full-access plugins remain privileged. Give them no new raw interface or authority.

**Device only** is an explicit durable deployment mode. The protected record, installed topology
and effective configuration on every role must agree that isolation is absent throughout the
domain. Measure the device on every use even then. **Paired** requires both live guards and both
live Engines for every admission. An idle tier, missing overlay, unreachable socket, disabled
local role, empty inventory or failed startup never selects device-only mode. Block inconsistent
configurations before activation. No fallback to full access.

## 2. Route and trust boundary

Today [sandbox-proxy](../../../docker/sandbox-proxy/haproxy.cfg) mounts the host socket through
[Compose](../../../docker/compose.yaml) and refuses `/info`. The [overlay](../../../docker/compose.extension-isolation.yaml)
routes through an [ACL](../../../docker/extension-engine-proxy/haproxy.cfg) and the
[isolation guard](../../../packages/kernel/src/extensions/isolated/engine-proxy.ts). Its projected
info omits ID. Its owner header identifies accounting scope. Neither that header nor an open
frontend connection authenticates the backend. Separate upstream dials can reach different Engines.

Proposed path for each role, with separate listeners and access controls per hop:

```
kernel == authenticated role ingress == guard
                                        | private request + one-use handle
                                        v
                                   existing HAProxy ACL
                                        | private return listener
                                        v
                                   same guard == measured direct Engine socket
```

1. Move the host socket exclusively to a minimal device guard. Only the isolation guard
   retains the dedicated socket. Keep HAProxy in each business path, including its method,
   path, query and body restrictions. Keep the sandbox inline copy synchronized. Remove
   direct listeners and bypass mounts. Limit the return listener to its ACL proxy. Neither
   proxy can dial an Engine. Publish no host port. Preserve non-root operation, restricted
   networks, pinned images and the isolation guard's owner, capacity and lifecycle checks.
2. Use a private per-role ingress authenticated with deployment-issued mutual TLS. The kernel
   verifies the expected role key against independently provisioned public trust, deployment,
   destination, protocol floor and active generation on the actual connection. The guard
   authenticates the kernel role too. Keep signing keys outside the kernel and plugin API.
   Use separate private guard-to-guard Unix sockets mounted only into the two guards with
   authenticated, role-bound messages. No generic probe listener or plugin-callable control
   operation. A nonce provides freshness only. Reject self-asserted keys and unsigned headers.
3. Keep the control exchange outside the HTTP API. The authenticated ingress reserves a
   specific upstream connection before accepting business bytes. After proof, it associates
   exactly one validated request with that reservation through a random single-use internal
   handle across the ACL. Bind the handle to the canonical operation and connection. Reject
   substitution, extra requests and client-supplied internal fields. Strip control metadata
   before dispatch and on return. Disable proxy retries, redispatch and reuse across requests.
   An ACL denial cancels the reservation. No route accepts a bare handle from a kernel.
4. Apply the same discipline to isolation traffic including startup, inventory, capacity,
   create, start, inspect, attach and cleanup. Replace fresh unmeasured dials in ordinary and
   attach paths. Keep the public projection on success and sanitize upstream failures too.
   Do not forward a raw info body, even on non-200 responses. The device ACL still denies
   info in every spelling. Only private guard code can measure identity.

## 3. Admission protocol

1. Before any dial, check the live revision grant at the current epoch, supported realm,
   named destination, operator allowlist, effective mode, address restrictions, operation
   and limits. Preserve the broker's closed selectors, framing and body validation. No
   plugin-supplied URL, credentials, socket, headers, redirect or org override. An optional
   operator pin adds a constraint. It cannot authorize or replace measurement.
2. On a fresh authenticated channel send a challenge bound to a random nonce, channel,
   deployment, role, destination, generation, protocol, caller and operation digest with a
   short deadline. Each guard opens its own direct socket, checks liveness and reads the
   complete bounded versioned info response. Require a valid status, unambiguous framing,
   exactly one canonical nonempty valid ID and a reusable connection with no trailing bytes.
   Reject duplicate or case-conflicting fields, malformed data, timeout, redirect, EOF and
   connection close. Never reconnect between measurement and operation.
3. In paired mode request a fresh peer measurement for this challenge over the private
   channel. The peer measures locally without initiating another challenge. Reserve bounded
   capacity for this path to avoid circular waits. Both guards verify role continuity against
   the same committed record and compare keyed identity tags using the **same** deployment
   key and encoding for equality. Authenticate roles separately. Reject equal, missing,
   changed or unverified identities. Keep the peer online through dispatch. Its probe socket
   never grants a future operation. Each direction must independently repeat this exchange.
4. Return a short-lived authenticated ready message bound to the full challenge, both
   endorsements in paired mode, and the pending socket reservation. The kernel verifies
   both role signatures against the enrolled keys and checks freshness and current authority
   before writing any business bytes on that channel. No ID or equality tag leaves the
   guards. Consume once at the guarded exit under the current admission fence. Recheck
   channel health, peer, generation, expiry and operation binding. Write only to the exact
   measured socket. Cancel on any change. A new connection always starts over.
5. Validate responses and upgrades as before. Only a validated exec-start 101 reaches the
   device client as a guarded duplex. Isolation attach remains internal. Apply bounded
   queues, backpressure, rate and byte caps, caller cancellation, lease and grant revocation
   throughout. Bound the whole proof by one acquisition deadline. Never extend a deadline
   per hop. Reject pending work and close active streams on detected peer loss, expired
   liveness, fencing or revocation. Release both reservations and quotas exactly once.
   Already dispatched effects cannot be recalled. Reconcile uncertain outcomes after proof
   recovers, without replaying the operation automatically.

No cached success, periodic sample, pin or approved identity set satisfies online admission.
Keep raw info, IDs, stable fingerprints, keys and proof material out of SDK results, headers,
errors, logs, metrics, traces, audit and support bundles. Return bounded reason codes. Audit
actor, role, generation, action and outcome only.

## 4. Enrollment, recovery and rollout

Use a protected deployment record in platform storage with a monotonic generation, mode,
topology commitment, public role keys and state. Keep guard keys and keyed role commitments
in separate persistent guard stores. A protected installation anchor outside those stores
binds the deployment and highest issued generation. Refuse rollback or disagreement. The
installer supplies trust roots through private provisioning, never through endpoint discovery.

| State | Permitted transition |
| --- | --- |
| Proven fresh | Only the trusted creation transaction for a new deployment can issue a one-use bootstrap capability bound to this host, layout and mode. Generate keys, measure and compare automatically. Users copy no ID. |
| Preparing | Serialize enrollment under a deployment lock. Persist guard preparations, consume the capability once and commit the matching generation by compare-and-set. Admit only after all required acknowledgements and matching durable state. Resume only the same authenticated transaction after a crash. |
| Active | Replicas read the same generation and verify it online. Restart retains assignments. No replica elects its own peer. |
| Blocked | Missing, corrupt, stale, restored or conflicting state, changed identity or lost trust stops admission. Empty disks, legacy installs and loss of all records cannot prove first installation. Require explicit recovery when origin is ambiguous. |
| Draining | Freeze both roles, fence old generations, revoke reservations and streams, drain workloads and require positive evidence of completion before activation of a replacement. |

The fresh-install signal must have independent provenance. Never recreate it from a missing
database row, volume or environment switch. If the installer cannot distinguish complete
loss from creation, require supervised initialization. A transient outage can recover with
fresh proofs under the unchanged record. It never triggers new enrollment.

If the independent anchor is lost and the highest issued generation cannot be recovered,
super admin consent cannot establish a higher generation. Keep the old domain closed, even
with matching snapshots and two healthy guards. Resume that domain only after trusted recovery
of its high-water mark and a verified transition above it. Alternatively, require independent
evidence that the old deployment is completely isolated, including disconnected members,
credentials, workloads, routes and rollback images. Only then may a super admin authorize
creation of a **new trust domain** with a new deployment identity, roots and keys. Reject
every old credential and proof. Never reset the counter within the old domain. If isolation
cannot be proven, stay closed.

Machine replacement, role reassignment, adding or removing isolation, key replacement and
state recovery require interactive **super admin** confirmation bound to the proposed change
and generation. Before confirmation, measure the candidate privately. Bind the single-use
approval to an internal keyed commitment covering the measured candidate identity for each
role, guard keys, proposed layout, mode, domain and generation. Show deployment, roles, reason
and impact without IDs or commitments. Immediately before commit, remeasure the actual
candidates under the drain fence and compare with the approved commitment in the conditional
transition. Invalidate approval on any change and require fresh confirmation. Missing proof
blocks commit. Never transfer consent to another daemon at the same address. No org admin,
plugin or unattended approval. Audit the decision. Freeze new work across all roles, fence
disconnected replicas and old routes, close long-lived connections, and account for running
containers and outstanding effects on both daemons. Allow only verified drain operations on
the old assignments. When proof is unavailable require trusted out-of-band shutdown evidence.
Silence or a lease timeout cannot prove absence. Re-measure and commit a higher generation
only after complete drain. A crash leaves admission closed until reconciled.

During rollout require (D_old ∪ D_new) ∩ (I_old ∪ I_new) = ∅ including rollback images,
raw clients and outstanding 101s. Stage guards and trust first behind closed admission.
Drain and physically fence legacy proxies, raw provider paths and incompatible kernels before
enabling the new route. Upgrade every kernel role and require authenticated readiness.
Mixed versions may serve only if all participants enforce the same floor, generation and
closed routes. Otherwise use a maintenance window. Rolling back cannot restore a bypass or
an older trust record. Revalidate under a newer generation or stay closed.

## 5. Alternatives and future work

A direct online comparison costs one extra peer measurement per admission here. An online
multi-node design would require a trusted exhaustive membership snapshot and live proof from
every reachable opposite-role backend, with churn fenced. Sampling a load balancer misses
members. Protected fixed identity sets enforced on **both** sides allow local membership
checks and central disjointness checks, but cannot establish current peer availability.
Future multi-host support would need a central authenticated inventory, signed versioned
role sets, protected enrollment, revocation and fencing across overlapping generations.
This draft enables neither distributed mode nor offline admission.

## 6. Acceptance and review

The [fake acceptance matrix](../plans/2026-12-12-device-engine-pairing.md#fake-acceptance-matrix)
is normative. Independent review must verify installer provenance and rollback protection,
authenticated reservation binding through both ACLs, complete route closure and drain evidence.
Block release on any unproven property. Fake tests cannot certify a real host's wiring.

## AGENTS.md rules touched

- **Sandboxes and device access** preserve provider binding, consent, command review, abort
  and network ceilings. Never publish the socket proxy.
- **Extensions and plugins** retain reviewed realm grants, live authority, isolation refusal
  and broker-only access. No additional SDK capability follows from pairing.
- **Multi-replica discipline and migrations** keep authority durable and transactional,
  serialize transitions with deployment locks outside transactions and record owed effects
  in the outbox. Use expand-only changes and immutable applied migrations.
- **Config, platform operations and tests** keep trust platform-only, require human web
  confirmation for security consent, and use deterministic fakes and state-driven waits.
- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
