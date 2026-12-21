# Isolation backends for enterprise deployments: a dedicated server and Kubernetes

For the Kubernetes-native isolation line (coordinator 1847c618, #1519 follow-up), 2026-12-21.
Revision 2, discovery and design only: no product code. The coordinator ruled Q3, Q5 and Q7;
the maintainer set the product direction (revision 2); Q1, Q2, Q6 and Q8 wait for the
maintainer, and implementation waits with them. Written against core `main` at `121b3fa42`.

The maintainer's goal: isolated extensions work on Kubernetes, managed clusters included (Alibaba
ACK is the final acceptance), under the same security model as today. Widened the same day:
judge the isolation backend against the deployment scenarios, for extension isolation **and**
conversation sandboxes, and say whether binding isolation to a dedicated Docker Engine is
reasonable at all.

**Product direction (maintainer, 2026-12-21).** Enterprise deployments are the target. The two
primary scenarios get full rigor: **(A) a dedicated server** (one Linux machine run by ops) and
**(B) a cluster** (Kubernetes, self-managed and ACK). Personal use on a laptop only needs to be
good enough to try Capybara: it runs in **personal mode** (§6), which is not isolated. v1 does no
Docker Desktop work, ships no macOS gVisor script and has no laptop isolation path.

Related: [Docker production transport](2026-12-19-docker-production-transport-design.md),
[E2B production transport](2026-12-19-e2b-production-transport-design.md),
[Engine pairing](2026-12-12-device-engine-pairing-design.md), the deployment guide's
[Supervised third-party extensions](../../deploy/README.md#supervised-third-party-extensions) and
[Isolated extensions on Kubernetes](../../deploy/README.md#isolated-extensions-on-kubernetes).

## Support matrix

"Isolation" is the supervised tier for third-party extensions (a revision that has no full-access
grant). "Conversation sandboxes" are `device-provider@2` devices an agent runs commands in
(device-docker, device-e2b); the user's own machine through `capybara-device` is a separate path
and works in every scenario. **Today** is what `main` ships; **v1** is this spec.

### Primary scenarios (full rigor)

| Scenario | Extension isolation today | Extension isolation v1 | Conversation sandboxes today | Conversation sandboxes v1 |
| --- | --- | --- | --- | --- |
| **A. Dedicated server** (one Linux machine) | **Yes**, with the dedicated userns Engine, guard + HAProxy, hostPath stage dir, `MemTotal` budget, `setup.sh` (RHEL 8 family tested). | Engine backend with a **runtime profile**: `runsc` on the Compose Engine (recommended, no second daemon) or `userns` on a dedicated Engine (today's path), per Q6 (§4). | Yes: device-docker through device-engine-guard (`runc` by default, `runsc` with `--oci-seccomp`); E2B; own device. | Unchanged; on the `runsc` profile the device Engine and the isolation Engine are the same daemon, which the pairing probe must then allow (§4.3). |
| **B1. Kubernetes, self-managed** | **Only by bolting a Docker host onto each node**: a dedicated Engine per kernel node outside the kubelet, a DaemonSet guard with `hostPath` socket and stage dir, a budget hand-computed from allocatable memory, slice weights the kubelet does not know (README.md:2574-2613). | **Kubernetes backend**: one pod per lane in a dedicated namespace, RuntimeClass `gvisor` (or Kata), created by the kernel through the API server; no Docker, no hostPath (§5). | **No in-cluster provider.** device-docker needs a Docker Engine (Docker-in-Docker is privileged); E2B works with internet egress. | E2B and own device. `device-kubernetes` (conversation sandboxes as pods on the same launcher) follows in its own spec (§7). |
| **B2. Kubernetes, managed (ACK)** | **No.** Managed node pools forbid a second container runtime daemon and custom host setup. | **Kubernetes backend** on an ACK Sandboxed-Container node pool (RuntimeClass `runv`, VM-based) with Terway NetworkPolicy (§5.13). | **No** in-cluster; E2B only where it is reachable (mainland China regions: usually not); own device. | As B1; `device-kubernetes` on `runv` (§7). |

### Personal mode (good enough to try)

| Scenario | Extension isolation | Conversation sandboxes |
| --- | --- | --- |
| **Laptop** (macOS / Windows with Docker Desktop, or Linux) | **Not isolated, by design** (§6). Third-party extensions run only after an explicit full-access approval per extension; trusted (bundled, verified official) extensions run as everywhere. Unchanged from today, stated plainly in the status card. | The own-device path (`capybara-device`). Docker devices on Docker Desktop stay refused (`root:root` socket, README.md:92, :1915): deferred non-goal (§11). |

## 1. What is true today

### 1.1 Where isolation touches Docker

Every Docker coupling sits behind one function and a handful of helpers in
`packages/kernel/src/extensions/isolated/sandbox.ts`, plus the guard that runs next to the
Engine:

| Concern | Today (Engine) | Where |
| --- | --- | --- |
| Create / start | `POST /v1.44/containers/create` through HAProxy to the guard; the guard builds the fixed request (`extensionContainerOptions`) and starts it | `sandbox.ts:713` `startExtensionSandbox`, `engine-proxy.ts:177` `launch`, `engine-policy.ts:86` |
| Stop / kill | `DELETE /containers/<name>?force=true&v=true`; `AutoRemove`; PID 1 exits on stdin EOF | `sandbox.ts:805`, `docker/extension-sandbox-entry.mjs:214` |
| RPC transport | The kernel **listens** on a Unix socket in the stage dir; the guard moves it into the lane's vault and binds it at `/run/extension-rpc.sock`; the credential goes over Engine **attach** stdin; stderr diagnostics come back over attach | `sandbox.ts:593` `listenForLane`, `child.ts:14-17` |
| File staging | The kernel packs the reviewed tree (`stagePackage`, digest-checked) into `<stage>/<name>.tgz`; the guard unpacks it into its vault and binds it read-only at `/app/extension` | `sandbox.ts:474`, `engine-binds.ts` |
| PostgreSQL reach | The kernel's multiplexer listens on a per-lane Unix socket `.pg-<sandbox>.<port>` in the stage dir; the guard binds it at `/run/extension-postgres/` | `pg-multiplexer.ts:1884`, `engine-proxy.ts:200` |
| Network egress | `NetworkMode: none`: the sandbox has no interface; every `ctx.net` call is an RPC the kernel brokers | `engine-policy.ts:115`, entry check `network` |
| Resources | Class sizes (`standard`/`control` 192 MiB 0.5 CPU, `stream` 384 MiB 1 CPU), 10 ms CFS period, `PidsLimit 32`, `nofile 128`, `core 0`, 16 MiB `/tmp` tmpfs, swap 0 | `engine-policy.ts:86-143` |
| Capacity | The guard's node budget from `MemTotal`/`NCPU`, fair share per supervisor, launch queue, `GET /capybara/budget`; the kernel's `NodeBudgetReader` | `engine-admission.ts`, `node-budget.ts`, `host.ts:7114` |
| Ownership / sweep | Labels `com.capybara.extension-sandbox*`, supervisor incarnation, `DELETE /capybara/sessions/<id>`, startup orphan sweep of exited containers | `sandbox.ts:287-324`, `host.ts:2119`, `host.ts:7104` |
| Readiness | `probeExtensionSandboxChecks`: `guard_reachability`, `engine_runtime` (cgroup v2, seccomp, userns or rootless), `image`, `postgres_socket` | `sandbox.ts:341`, `host.ts:2303` |
| In-sandbox checks | PID 1 refuses to start the worker unless: userns remapped, no caps, `NoNewPrivs` + seccomp, **no external interface**, ro `/` and `/app/extension`, tmpfs `/tmp`, cgroup `memory.max`/`swap 0`/`pids.max ≤ 32`/`cpu.max`, `nofile 128`, `core 0` | `docker/extension-sandbox-entry.mjs:91-182` |
| Config | `extensionHost.isolation.{engineUrl, image, socketDir, postgresSocket}` | `config/schema.ts:656-698` |
| Host prep | Dedicated userns Engine, state filesystem with `stage`+`binds` on one mount, UIDs 10001/10002, `setup.sh` | `docker/isolation-host/`, `docker/compose.extension-isolation.yaml` |

There is already a seam: `IsolatedLanes` takes `startSandbox?: typeof startExtensionSandbox`
(`lanes.ts:400`, tests only). The `ExtensionSandbox` it returns (`input`, `output`, `stderr`,
`exited`, `close`) is backend-neutral already; only its options (`engineUrl`, `stagingDir`,
`postgresSocket` as a path) and the host's budget / sweep / session calls are not.

### 1.2 What does not depend on the backend

Kept as is by this spec: grants per revision and realm, review and approval, the 5 s grant
epoch and fail-closed cached authority, admission of extension points (`admission.ts`), the
credential broker, the RPC protocol and its codecs (`rpc*.ts`, `codecs/`), lanes, lane groups,
fair queueing and quotas (`lanes.ts`, `lane-*.ts`, `fair-queue.ts`), the brokered `ctx.net`
(`net-handle.ts`, `network-allowance.ts`), the PostgreSQL multiplexer's pooling, leases, SQL
guard and upstream (`pg-multiplexer.ts`, `pg-upstream*.ts`), object-store, push, model and device
brokers, metrics and diagnostics. The child (`child.ts`) only needs an RPC socket at
`/run/extension-rpc.sock`, a credential on stdin, and a PostgreSQL socket directory.

### 1.3 The PostgreSQL doc defect (README.md:2558 vs :2608)

**README.md:2558 is current; README.md:2608-2611 is stale.** Both landed on 2026-12-12: the
Kubernetes section (#1863, 3.2f) was written before the TCP + TLS upstream (#1867, 3.1d) merged,
and #1867 rewrote only the bullet at 2558. `extensionHost.isolation.postgresSocket` is optional
(`config/schema.ts:688`): unset, the multiplexer connects over TCP to `db.url`'s host with
`sslmode=verify-full` (`pg-upstream-target.ts`). The per-lane socket the **sandbox** sees is a
different thing: it is always the multiplexer's lane socket in `socketDir`, never the upstream.
Fix (docs task T0 below): delete the "PostgreSQL by a Unix socket" bullet at 2608 and point to the
TCP + TLS bullet; say in both places that `socketDir` (the stage dir) is still a shared hostPath
under the Engine backend. The Kubernetes backend removes `socketDir` entirely (§5.6).

## 2. Is a dedicated Docker Engine the right boundary?

**No, not as the only backend.** What the security model needs is: a kernel boundary between
extension code and the host (syscall surface not the host kernel's, or a VM), no network except
the kernel's broker, bounded resources, a fixed sandbox shape the kernel cannot be tricked out
of, and kill on revocation. A dedicated userns Engine is one way to get the first item on a
Linux host; everything else is the guard re-implementing, by hand, what an orchestrator does.
Its costs:

- **It only exists on a Linux host you control.** Docker Desktop (no userns, `root:root` socket),
  managed Kubernetes (no second daemon, no host setup) and most enterprise clusters are out.
- **Userns-remap is daemon-wide**, which is why it must be a *second* Engine; that brings a second
  data root, bridge, slice, socket GID, state filesystem and a host reboot for cgroup v2.
- **The guard duplicates the scheduler.** `MemTotal` is the whole host, so on shared nodes the
  budget is a number the operator computes (README.md:1490, :2597); the kubelet does not see the
  sandboxes' memory; CPU weights fight `kubepods.slice` (README.md:2584).
- **The boundary is weaker than the alternatives.** runc + userns still exposes the host kernel's
  full syscall surface to extension code. gVisor (`runsc`) or a VM runtime does not; the project
  already prefers `runsc` for conversation sandboxes (README.md:1854).

**The split this spec proposes:**

| Backend | Where | Boundary | Who enforces the shape |
| --- | --- | --- | --- |
| `engine` | A dedicated server (scenario A) | `runsc` (new default profile) or runc + userns on a dedicated Engine (today) | The guard (unchanged role), now also checking the runtime |
| `kubernetes` | Any cluster, self-managed or managed (scenarios B1, B2) | RuntimeClass `gvisor` (runsc) or a VM runtime (Kata, ACK `runv`) | The API server: Pod Security Admission `restricted` + a ValidatingAdmissionPolicy, plus the kernel's own checks |

Both keep: the kernel builds every request, the sandbox holds no secret it did not get from the
kernel for this lane, all egress is brokered, fail closed when any check fails.

## 3. The backend interface

`IsolatedLanes` keeps calling one function; the host picks the backend from config once.

```ts
/** One isolated sandbox per lane. Implementations: EngineBackend (today), KubernetesBackend. */
interface SandboxBackend {
  readonly kind: "engine" | "kubernetes";
  /** Readiness as named checks (the isolation status card); never throws. */
  probe(): Promise<SandboxProbe>;
  /** Start one lane's sandbox. Throws ExtensionSandboxCapacityError / ExtensionSandboxError. */
  start(options: SandboxStartOptions): Promise<ExtensionSandbox>;
  /** Capacity as the replica sees it (admits per class), or undefined if the backend has none. */
  capacity(): CapacityView | undefined;
  /** Replica start: sweep what this deployment's dead replicas left (idempotent, multi-replica safe). */
  sweep(): Promise<void>;
  /** Replica shutdown, after its lanes closed: retire this incarnation's ownership record. */
  endSession(): Promise<void>;
}

interface SandboxStartOptions {
  sandboxId: string;            // the lane nonce
  session: string;              // the host incarnation
  package: { root: string; files: PackageFileDigests };
  /** The lane's PostgreSQL attachment, or absent for lanes without database access. */
  postgres?: PgLaneAttachment;
  laneClass: SandboxClass;
  priority: LaunchPriority;
  signal?: AbortSignal;
}

/** Replaces the socket path: the multiplexer accepts the lane's client streams from any transport. */
interface PgLaneAttachment {
  port: number;                 // the upstream port the child sees in .s.PGSQL.<port>
  accept(stream: Duplex): void; // one child connection; lease-token auth unchanged
  /** Engine backend only: the Unix socket the guard binds (today's .pg-<sandbox>.<port>). */
  socketPath?: string;
}
```

Changes this implies outside the backends: `pg-multiplexer.ts` `openLane` returns a
`PgLaneAttachment` (its Unix server becomes one way to call `accept`); `host.ts` stops calling
`readNodeBudget` / `sweepExtensionSandboxOrphans` / `endSandboxSession` directly; the status
card's check names become backend-specific (§5.11). The engine backend is today's `sandbox.ts`
moved behind the interface, byte-for-byte the same requests.

## 4. The engine backend (scenario A: a dedicated server)

### 4.1 Runtime profiles

`extensionHost.isolation.engine.runtime`: `runsc` | `userns`.

- **`runsc` (recommended, new).** The guard creates sandboxes with `HostConfig.Runtime: "runsc"`
  and requires the Engine's `/info` `Runtimes.runsc` to carry `--oci-seccomp` (the same test the
  device guard runs, README.md:1864). No userns requirement, so **any** Engine on the host works,
  including the one Compose already uses: no second daemon, no `daemon.json` userns, no separate
  data root or bridge. The guard keeps its fixed request, labels, budget and sweep.
- **`userns` (today).** Unchanged: a dedicated userns or rootless Engine.

The stage dir stays a host directory shared by the guard and the kernel roles at the same path
(binds need host paths). With the `runsc` profile on the Compose Engine it can be a named volume
mounted into both (the Engine resolves its mountpoint), which removes the state filesystem step
of `setup.sh` for hosts that accept the volume quota of the Docker data root (Q6).

### 4.2 In-sandbox checks under runsc

The entry's `user_namespace` check (remapped `uid_map`) does not hold under gVisor with
`hostUsers` default. The guard passes the profile in PID 1's argv (it already passes the limits);
under `runsc` the entry replaces `user_namespace` with `sandbox_kernel` (a positive gVisor
signal, pinned during task E2: gVisor's `/proc/version` and the Sentry's synthetic `dmesg`) and
keeps every other check. Cgroup reads under gVisor come from its emulated cgroupfs; task E2
verifies the limits it reports equal the host's and, where they do not, the guard's own
post-create `inspect` of `HostConfig` is the authority (the guard already refuses an Engine
create with `Warnings`).

### 4.3 Pairing with device-docker

The device guard's peer probe compares the device Engine with the isolation Engine and refuses
when they are the same daemon (paired mode, compose overlay comment). On the `runsc` profile they
**are** the same daemon by design. The probe must then require that both run `runsc`
(isolation sandboxes and devices) rather than distinct daemons; the pairing record keeps the
Engine identity. Owner: the device line; task E3 writes the delta to
[Engine pairing](2026-12-12-device-engine-pairing-design.md).

## 5. The Kubernetes backend (scenarios B1 and B2: a cluster)

### 5.1 Objects and RBAC

The operator applies one manifest set (later the Helm chart's `isolation` values) once, with
cluster-admin. The kernel's own ServiceAccount then needs nothing cluster-wide except TokenReview.

| Object | Purpose |
| --- | --- |
| Namespace `capybara-sandboxes` (configurable), labels `pod-security.kubernetes.io/enforce=restricted`, `…/enforce-version=latest` | Holds only sandbox pods and their Leases |
| ServiceAccount `capybara-sandbox` in it, `automountServiceAccountToken: false`, **no RoleBindings** | Identity of sandbox pods; its tokens open nothing at the API server |
| RuntimeClass `capybara-gvisor` (handler `runsc`) or the platform's VM class (`kata`, ACK `runv`), with `scheduling.nodeSelector`/`tolerations` for the sandbox node pool and `overhead.podFixed` | Puts sandboxes on nodes that have the runtime; overhead counts in scheduling and quota |
| PriorityClasses `capybara-sandbox-demand`, `capybara-sandbox-prewarm`, same value, `preemptionPolicy: Never` | Only quota scopes (§5.8); never preempt a live lane |
| ResourceQuota `sandboxes` (pods, `limits.memory`, `limits.cpu`) and `prewarm` (scoped to the prewarm class, ¾ of each) | The node budget's replacement |
| LimitRange | Rejects a pod without limits (defence in depth) |
| NetworkPolicies (§5.7) | Deny all; sandbox → owning kernel's link port only |
| ValidatingAdmissionPolicy + Binding `capybara-sandbox-shape` (§5.3) | The guard's fixed request, enforced by the API server |
| Role in the sandbox namespace for the kernel SA: `pods` create/get/list/watch/delete; `leases` create/get/list/update/delete; `resourcequotas` get/list/watch | Everything the kernel does |
| ClusterRole: `tokenreviews` create | Verifying sandbox identity (§5.4) |

No `pods/exec`, `pods/attach`, `secrets`, `configmaps`, `services` or anything outside the
namespace. A stolen kernel SA token can therefore only create pods that pass §5.3: the pinned
runtime image in the sandbox runtime with no egress except kernel link ports.

### 5.2 The pod

One pod per lane, named `capybara-ext-<sandboxId>`, created by the kernel with exactly:

- `runtimeClassName` from config; `priorityClassName` demand or prewarm; `restartPolicy: Never`;
  `serviceAccountName: capybara-sandbox`; `automountServiceAccountToken: false`;
  `enableServiceLinks: false` (no service env vars); `hostNetwork/PID/IPC: false`;
  `shareProcessNamespace: false`; `hostname: extension`; `dnsPolicy: None` with
  `dnsConfig.nameservers: [127.0.0.1]` (no resolver: the sandbox has nothing to resolve);
  `terminationGracePeriodSeconds: 0`; `ownerReferences` → this incarnation's Lease (§5.9).
- Image `<runtime image>@sha256:<digest>` (the same reviewed runtime index the release pins),
  `imagePullPolicy: IfNotPresent`, optional `imagePullSecrets` from config (ACR mirror on ACK).
- `securityContext` (pod and container): `runAsNonRoot`, `runAsUser/Group 10001`,
  `allowPrivilegeEscalation: false`, `capabilities.drop: [ALL]`, `readOnlyRootFilesystem: true`,
  `seccompProfile: RuntimeDefault`.
- **Init container `fetch`** (same image, `runAsUser 10002`): authenticates on the link (§5.4),
  receives the package archive, verifies its SHA-256 against the digest in its argv, unpacks into
  the `package` emptyDir (disk, `sizeLimit` 96 MiB, files mode 0444, dirs 0555), exits. The main
  container mounts `package` **read-only** at `/app/extension`, so the entry's
  `read_only_mounts` check keeps its meaning.
- Volumes: `package` (above), `tmp` (emptyDir `medium: Memory`, `sizeLimit: 16Mi`) at `/tmp`,
  `run` (emptyDir `medium: Memory`, 1 MiB) at `/run` for the local sockets, and a projected
  ServiceAccount token, `audience: capybara-sandbox`, `expirationSeconds: 600`, at
  `/var/run/capybara/token`. Nothing else: no hostPath, no Secret, no ConfigMap.
- Resources: requests = limits (Guaranteed QoS) from the class table (§5.8), `ephemeral-storage`
  request/limit 128 MiB.
- Args (the guard's `Cmd` today, plus the link): class memory, CPUs, the class ceiling, profile
  `kubernetes`, the owning kernel pod's IP and link port, the link certificate's SHA-256
  fingerprint, the lane id, the package digest. None of these is secret.

### 5.3 The shape, enforced by the API server

PSA `restricted` covers non-root, no privilege escalation, dropped capabilities, seccomp and no
hostPath. It does not cover the runtime class, image, service account or volumes, so a
`ValidatingAdmissionPolicy` (GA since Kubernetes 1.30, CEL, no webhook to run) bound to the
namespace denies any pod that does not have: the configured `runtimeClassName`; exactly one
container and one init container, both with the pinned image by digest; the sandbox SA and
`automountServiceAccountToken: false`; only the four volumes of §5.2 with those sources and the
token audience; `enableServiceLinks: false`, `dnsPolicy: None`; requests equal to limits; the
`capybara.dev/sandbox` labels; an owner reference to a Lease. The policy's parameters (image
digest, runtime class) come from a ConfigMap the operator owns, not the kernel. Upgrading the
runtime image updates that ConfigMap first (release note step).

The kernel checks the same shape on its side before create and re-reads the created pod's spec
(`runtimeClassName`, `nodeName`'s RuntimeClass handler) before handing it any data, so a cluster
whose policy is missing still fails closed at the kernel. The readiness probe (§5.11) verifies the
policy is **in force** by dry-run.

### 5.4 The link: how the sandbox reaches its kernel

There is no shared filesystem, so the RPC and PostgreSQL Unix sockets become one TLS link per
lane over the pod network. **The sandbox dials its kernel** (as today the child connects to a
socket the kernel listens on):

1. Each kernel replica that serves isolated lanes listens on a link port
   (`extensionHost.isolation.kubernetes.linkPort`, default 7443) with an ephemeral self-signed
   certificate generated at process start (P-256, in memory only). The pod gets its fingerprint
   in argv and pins it, so only that replica process can be its peer; the API server protects
   the pod spec's integrity.
2. The first connection (from `fetch`, then from the entry) sends `hello{lane, token}` where
   `token` is the projected SA token. The kernel calls TokenReview with audience
   `capybara-sandbox` and accepts only when the token is valid, the SA is `capybara-sandbox` in the
   sandbox namespace, and `authentication.kubernetes.io/pod-name` / `pod-uid` equal the pod the
   kernel created for that lane (UID recorded from the create response). The token grants nothing
   at the API server (wrong audience, no bindings).
3. On the authenticated entry connection the kernel issues a 32-byte **link secret** for the lane
   (as today's RPC credential: random, single lane, never stored). Further connections of that
   lane (PostgreSQL clients) present it instead of a new TokenReview.
4. Streams: `package` (fetch only, once), `rpc` (exactly one per lane: a second is refused, as
   `MAX_AUTH_ATTEMPTS` does today), `pg` (up to the multiplexer's `MAX_LANE_CLIENTS`).

Inside the pod the entry (PID 1) bridges: it listens on `/run/extension-rpc.sock` and
`/run/extension-postgres/.s.PGSQL.<port>` in the `run` emptyDir, generates the local RPC
credential and passes it to the worker on stdin as today, and forwards each local connection over
its own TLS connection. `child.ts` is unchanged. Whatever the entry holds the worker may be
assumed to hold too (same pod, and the worker is the lane): the link secret and token authorize
nothing beyond this lane's own RPC and database leases, which is today's trust level.

Diagnostics (stderr, `capybara-cpu-v2` samples) move from attach to a `diag` stream on the link.

Rejected alternatives: **kernel dials the pod** (needs pod ingress plus a bootstrap secret in
the pod spec or a Secret); **pods/attach for the credential** (one long-lived API server stream per
lane, and managed API servers throttle; kept as fallback in Q2); **a Secret per lane** (lands in
etcd and in audit logs at `RequestResponse` level).

### 5.5 Package delivery

The kernel streams the same archive `stagePackage` builds today (reviewed digests checked, at most
64 MiB packed / 96 MiB unpacked) on the `package` stream. `fetch` checks the digest in its argv,
unpacks with the same rules the guard applies (`engine-binds.ts`: no links except the host
packages, no special files, size bounds) and exits non-zero on any mismatch, which fails the pod
and the lane start. Package bytes never touch a volume outside the pod. A future option is
Kubernetes image volumes (OCI artifacts per revision), not needed now.

### 5.6 PostgreSQL

Unchanged above the transport: the multiplexer still runs in the kernel process, the upstream is
`db.url` over TLS (or a socket the kernel pod mounts), lease tokens are per invocation, and the
pod never sees a password. Only the lane attachment changes: `pg` link streams go to
`PgLaneAttachment.accept`. `socketDir` is not used by this backend. The connection limit formula
is unchanged (it counts kernel replicas, not sandboxes).

### 5.7 Network and egress

Today the sandbox has no interface. A pod always has one, so the boundary becomes a policy that
admits exactly one destination. **This is the one real change to the security model (Q1).**

- `NetworkPolicy default-deny` on the sandbox namespace: `podSelector: {}`, `policyTypes:
  [Ingress, Egress]`, no rules. Nothing reaches sandboxes; sandboxes reach nothing, DNS and cloud
  metadata (`169.254.169.254`, Alibaba `100.100.100.200`) included.
- `NetworkPolicy sandbox-link`: egress from sandbox pods to pods labelled
  `capybara.dev/isolation-link=true` in the kernel namespace, TCP `linkPort` only.
- In the kernel namespace: ingress to the kernel pods from the sandbox namespace on `linkPort`
  only (the HTTP port stays closed to them).
- `ctx.net` is unchanged: brokered by the kernel over RPC, judged by `network-allowance.ts`.
- The entry's `network` check changes from "no external address" to "exactly one interface"
  under the `kubernetes` profile; the actual guarantee is verified from outside (§5.11).

NetworkPolicy is only as good as the CNI. Flannel alone enforces nothing; k3s enforces with its
built-in kube-router; ACK enforces with Terway (shared ENI mode; not exclusive ENI). Hence the
active probe in §5.11, which refuses isolation when the policy does not hold.

### 5.8 Resources and capacity

- **Classes.** The same table, as `limits`: `standard`/`control` 192 MiB / 500m, `stream` 384 MiB /
  1000m, overridable per class in config (today's guard env vars move to
  `extensionHost.isolation.kubernetes.classes`). RuntimeClass `overhead` adds the runtime's own
  cost on top (gVisor Sentry, VM).
- **CPU period.** The kubelet's CFS period is 100 ms unless the node pool sets
  `cpuCFSQuotaPeriod` (alpha gate, unavailable on ACK). The 10 ms period that fixed tail
  latency on the Engine (#1519) is therefore not available; the acceptance runs measure it (Q5).
- **Swap.** Guaranteed pods get no swap under any `NodeSwap` setting.
- **PIDs and files.** Kubernetes has no per-pod PIDs or ulimit field. The entry sets
  `RLIMIT_NOFILE 128` and `RLIMIT_CORE 0` for the worker before exec (a small exec wrapper; lowering
  needs no privilege) and `RLIMIT_NPROC 32` for UID 10001; the node pool's kubelet
  `podPidsLimit` is the outer bound (ACK supports custom kubelet parameters). Task K2 verifies each
  under gVisor and `runv`; where a limit does not hold, the check fails closed.
- **Node budget → ResourceQuota.** The scheduler places pods by requests on the sandbox node pool;
  the cluster autoscaler may grow it. The namespace quota bounds the deployment's total. A create
  refused for quota (403 `exceeded quota`) maps to `ExtensionSandboxCapacityError` `budget`
  (memory/CPU) or `sandboxes` (pod count); a pod still `Pending` / `Unschedulable` past the launch
  wait (5 s demand, as today, configurable) is deleted and maps to `launches`. `capacity()` reads
  the quota's `status.used` / `hard` through a watch (no polling per lane) for the existing gauge
  and the scale-up skip.
- **Demand before prewarm.** The `prewarm` quota caps prewarmed pods at ¾ of the total, as the
  guard does with slots. Per-replica fair share (the guard's `limit ÷ live supervisors`) is not
  reproduced in v1 (Q3, ruled); it is v2 item V1 (§10).
- **Launch concurrency.** Per replica, at most `maxConcurrentLaunches` pod creates in flight
  (default 8) and a client-side API rate limit, to protect the API server; the kubelet and
  scheduler bound the rest.

### 5.9 Lifecycle, kill and sweep

- **Start:** create Lease if absent → create pod (`dryRun` never) → watch it to `Running` and its
  link `hello` → hand over package, then RPC. Abort before ready deletes the pod.
- **Stop / kill / revocation:** `close()` first **destroys the link** (the entry SIGKILLs the
  worker and exits on link loss, as it does on stdin EOF today, so the extension loses every
  brokered capability at once, before any API call), then `DELETE pod` with `gracePeriodSeconds:
  0` and a UID precondition. A failed delete raises `ExtensionSandboxUnconfirmedCleanupError`
  (existing retry path); the sweep is the backstop. Revocation, grant epoch and replacement keep
  their current fences; they end in `close()`.
- **Link loss:** TCP keepalive (10 s) and an application ping on the link; the entry exits when the
  kernel is gone, and the kernel ends the lane when the pod is gone. A pod that never says `hello`
  within 30 s of `Running` is deleted.
- **Ownership:** each kernel incarnation owns a `coordination.k8s.io/Lease`
  `capybara-replica-<incarnation>` in the sandbox namespace and renews it every 10 s; every sandbox
  pod has an `ownerReference` to it. Renewing its own Lease is the replica's own state (bounded,
  idempotent, stopped on shutdown), like the replica-local counter flushes AGENTS.md allows.
- **Shutdown:** after its lanes close the replica deletes its Lease with `propagationPolicy:
  Background`; the garbage collector deletes any pod it missed.
- **Sweep:** a `@LockedInterval` job in `WorkerModule` (one replica at a time): delete Leases
  whose `renewTime` is older than 60 s (the garbage collector then removes their pods); delete
  sandbox pods in phase `Succeeded`/`Failed`; delete sandbox pods older than 60 s whose owner Lease
  does not exist. All state is in the API server; no process memory, no Redis needed.

### 5.10 In-sandbox checks under `kubernetes`

PID 1 still refuses to start the worker unless its checks pass, with the profile in argv:
capabilities, `NoNewPrivs`, read-only `/` and `/app/extension`, tmpfs-like `/tmp` within 16 MiB,
memory and CPU limits no looser than argv, `RLIMIT_*` as set, one network interface, and the
runtime's positive signal (`sandbox_kernel`: gVisor, or a guest kernel distinct from the node's
for VM runtimes; pinned in task K2). `user_namespace` is not required: the runtime is the
boundary, and `seccomp` is checked as "filter present" where the runtime reports it (runsc needs
`--oci-seccomp` in the containerd runtime options, as for devices).

### 5.11 Readiness (the isolation status card)

`probe()` runs, read-only, in order, with the existing card's semantics:

| Check | How |
| --- | --- |
| `api_access` | `SelfSubjectAccessReview` for each verb of §5.1 |
| `runtime_class` | RuntimeClass exists, handler is in the allowed set (`runsc`, `kata*`, `runv`) |
| `admission_policy` | Dry-run (`dryRun=All`) creates of three non-conforming pods (no runtime class, a hostPath volume, a foreign image) are each **refused** by the API server |
| `network_policy` | A probe pod (same shape, `probe` mode) tries the kernel's link port (must connect), a second kernel port that is not allowed, the API server's Service IP and the metadata address (must all fail); run at start and every 10 min by the sweep job, result in PG |
| `image` | The probe pod ran the pinned digest (`status.containerStatuses[].imageID`) |
| `postgres_socket` | Unchanged (upstream config) |

Any failure keeps isolated revisions unavailable, as today.

### 5.12 Multi-replica

Each replica serves its own lanes and listens on its own link port; pods dial their owner's pod
IP, never a Service, so no load balancer can hand a lane to another replica. Shared state is the
API server's (pods, Leases, quota) and PG (probe results); nothing in process memory beyond the
replica's own lanes, which is today's model. HPAs may scale kernel pods freely; the connection
limit formula counts kernel pods as before.

### 5.13 What a managed cluster may forbid (ACK in particular)

| Need | Self-managed (k3s, kubeadm) | ACK | If missing |
| --- | --- | --- | --- |
| Sandbox runtime | Install runsc on a node pool, containerd handler `runsc` with `--oci-seccomp` | **No gVisor.** Sandboxed-Container node pools (RuntimeClass `runv`, a lightweight VM with its own kernel), Alibaba Cloud Linux 3, no custom images, separate node pool | Refuse isolation (no runc fallback) |
| NetworkPolicy | k3s built in; Calico / Cilium | Terway shared ENI mode (eBPF from 1.9); Sandboxed-Container supports Terway with restrictions (no exclusive ENI, no DataPath V2) | `network_policy` probe fails → refuse |
| ValidatingAdmissionPolicy | Kubernetes ≥ 1.30 | Supported on current versions | Refuse (`admission_policy`); no Kyverno/Gatekeeper alternative in v1 (Q7, ruled) |
| TokenReview, projected tokens | Standard | Standard | — |
| PSA labels | Standard | Standard | — |
| Pod-level overhead, PIDs | kubelet config | Custom kubelet parameters on node pools | Entry rlimits still apply |
| Image registry | Any | ACR mirror (GHCR is slow or unreachable from mainland regions); pin by digest | `imagePullSecrets` config |

ACK serverless pods (ECI virtual nodes) also give per-pod VMs, but their NetworkPolicy path is
separate and was not confirmed; not a target for v1.

## 6. Personal mode (a laptop: not isolated)

A laptop deployment (Docker Desktop on macOS / Windows, or Linux) only needs to be good enough to
try Capybara. It gets **no isolation backend in v1**, and the product says so instead of
pretending otherwise:

- **Third-party extensions run with full access, or not at all.** With no isolation backend
  configured, a third-party revision activates only after an explicit full-access approval of
  that revision (per extension, per realm), as today. Trusted revisions (bundled pins, verified
  official marketplace packages) run as in every deployment.
- **What a full-access approval trusts.** The revision runs in the kernel process: it can read
  everything the kernel can (the master key, the database as the kernel's login, every org's
  data, every stored credential) and reach any network the laptop reaches. The approval is
  trusting the extension's author with the whole deployment. That is acceptable on a single-user
  laptop holding the user's own data; it is not a mode for a shared or enterprise deployment.
- **Conversations run on the user's own machine** through `capybara-device` (the own-device path),
  under its own consent and approval rules. Docker devices on Docker Desktop stay refused (the
  `root:root` socket); E2B works where the laptop reaches it.
- **Visible.** The isolation status card and the extension review page name the mode: "Personal
  mode: extensions are not isolated; approving full access trusts the extension with this whole
  deployment." Wording goes through i18n (zh: 平台, 智能体 rules apply). This is the only v1 work
  for laptops (task P1).
- **No "dev isolation".** A runc sandbox on Docker Desktop shares the VM kernel with the kernel
  containers and PostgreSQL, so an escape reaches every secret; calling it isolated would be
  wrong. A Linux laptop owner who wants isolation can follow scenario A's `runsc` profile, but
  that is not a supported or tested path in v1.

## 7. Conversation sandboxes on Kubernetes

Out of scope for the implementation here, in scope for the plan. device-docker cannot run in a
cluster without Docker-in-Docker (privileged, forbidden by PSA and by ACK). The pod launcher of §5
(namespace, RuntimeClass, VAP, Leases, sweep, quota) is general; a `device-kubernetes` provider
(kernel-built transport like `dockerTransport`, `device-provider@2`) would run each device as a pod
in its own namespace, with egress through the existing `capybara-sandbox-egress` proxy as the only
allowed NetworkPolicy destination, and file systems as PVCs. It gets its own spec after K4, owned
by the device line. Until then, E2B is the cluster's conversation sandbox where it is reachable.

## 8. Config

Before 0.1.0, so the shape changes directly:

```yaml
extensionHost:
  isolation:
    backend: engine | kubernetes
    image: "sha256:…"            # engine: local image ID; kubernetes: digest of the pinned reference
    engine:                       # today's fields, moved
      url: http://extension-engine-proxy:2375
      runtime: runsc | userns
      socketDir: /srv/capybara-engine/stage
      postgresSocket: /var/run/postgresql/.s.PGSQL.5432   # optional, unchanged meaning
    kubernetes:
      namespace: capybara-sandboxes
      runtimeClass: capybara-gvisor
      imageRepository: ghcr.io/capybara-hq/capybara-extension-runtime
      imagePullSecrets: []
      linkPort: 7443
      podIp: ${POD_IP}             # downward API
      classes: { standard: { memory: 192Mi, cpu: 500m }, stream: …, control: … }
      maxConcurrentLaunches: 8
      launchWaitMs: 5000
```

All fields `platformOnly`, not hot. The kubernetes backend reads in-cluster credentials only
(the pod's own SA token); no kubeconfig field.

## 9. Acceptance plan

**Dev: self-built k3s with gVisor** (a disposable VM on the Mac or a host the maintainer gives;
never load1/2/3, prod or dev):

1. k3s single node + one agent labelled `capybara.dev/sandbox=true`, tainted; runsc installed,
   containerd handler `runsc` with `--oci-seccomp`; kube-router NetworkPolicy on.
2. Apply the manifests of §5.1; install the kernel (api, worker, gateway) from the release images
   with `backend: kubernetes`; PostgreSQL with TLS.
3. Status card: all checks `ok`. Then break each guardrail in turn and see the matching check
   fail and isolated starts refuse: delete the VAP binding; switch the CNI policy off (or apply an
   allow-all egress policy); delete the RuntimeClass; change the image digest; remove TokenReview
   from the ClusterRole.
4. Function: the existing isolated conformance suites (model provider, channel, object store,
   connector, web-fetch) against a k3s-backed kernel; a third-party fixture extension with
   `ctx.db`, `ctx.net`, policy hooks.
5. Adversarial: from inside a sandbox (fixture extension running arbitrary commands): no DNS, no
   metadata, no API server, no other kernel port, no other sandbox; fork bomb stops at 32;
   allocation OOM-kills only that pod; `nofile` 128; package dir not writable.
6. Lifecycle: revocation kills within one grant epoch (link destroyed, pod gone); kill -9 a
   kernel pod and see its pods gone within 70 s (Lease expiry + GC); scale kernel 1 → 3 → 1
   under load with no leaked pod; quota exhausted gives `budget` refusals, prewarm capped at ¾.
7. Measure, on the same workload on both backends: cold start p50/p95 and steady call latency
   of the Kubernetes backend (100 ms CFS period) against the Engine path (10 ms). The difference
   is documented only after this measurement (Q5, ruled); no threshold or timeout is loosened.

**Final: ACK** (a cluster the maintainer provides; no cluster creation here):

1. ACK managed, Kubernetes ≥ 1.30, Terway shared ENI with NetworkPolicy, a Sandboxed-Container
   node pool (`runv`), images mirrored to ACR, PostgreSQL on RDS with its CA.
2. Steps 2–7 above with `runtimeClass: runv`; step 5 additionally checks `100.100.100.200`.
3. HPA on api to its maximum; recompute `db.extensionConnectionLimit` from that maximum.
4. Sign-off: the status card all `ok`, the adversarial list passes, no leaked pods after a
   rollout of the kernel Deployment.

## 10. Task outline (for the plan)

Grouped by scenario. Shared work first; A and B can run in parallel after B1.

| # | Scenario | Task | Risk |
| --- | --- | --- | --- |
| T0 | all | Docs: fix README.md:2608 (§1.3; #2463) | low |
| B1 | A + B | `SandboxBackend` interface; move `sandbox.ts` behind it as `EngineBackend`; `PgLaneAttachment` in the multiplexer; host calls through the interface; no behaviour change | medium |
| E1 | A | Engine `runsc` profile in the guard (runtime check, `HostConfig.Runtime`) and config (Q6 decides whether `userns` stays) | high (security) |
| E2 | A | Entry profiles (`sandbox_kernel`, cgroup authority under runsc) | high |
| E3 | A | Pairing probe delta with the device line | medium |
| E4 | A | Dedicated-server acceptance: `setup.sh` / `capybara doctor isolation` for the `runsc` profile on the RHEL 8 family and one current distribution; the §9 adversarial and lifecycle lists on the Engine backend | medium |
| K1 | B | Link protocol: TLS listener, TokenReview auth, link secret, streams; entry bridge; `fetch` init mode | high |
| K2 | B | `KubernetesBackend`: pod spec, create/watch/delete, capacity from quota, Lease ownership, sweep job; entry rlimits | high |
| K3 | B | Manifests (namespace, PSA, VAP, quotas, NetworkPolicies, RBAC) + `probe()` checks incl. dry-run and the network probe pod | high |
| K4 | B1 | k3s + gVisor acceptance (§9 dev); docs "Isolated extensions on Kubernetes" rewritten | medium |
| K5 | B2 | ACK acceptance (§9 final) | medium |
| D1 | B | `device-kubernetes` spec (device line) | — |
| P1 | personal | Name personal mode on the isolation status card and the extension review page (§6), zh and en | low |
| V1 | B (v2) | Per-replica guaranteed share of the sandbox quota (a Redis-held reservation per live replica, the guard's `limit ÷ live supervisors`), Q3 | medium |

Implementation waits for the maintainer's answers to Q1, Q2, Q6 and Q8.

Tests: unit tests for the pod spec builder, VAP CEL (evaluated with the upstream CEL library
against fixture pods), quota error mapping, Lease sweep decisions; integration tests against a
fake API server (new `startFakeKubernetes` in `@capybara-hq/testing`: pods, leases, quota,
TokenReview); live tests on k3s only when `CAPYBARA_TEST_K8S_KUBECONFIG` is set.

## Open questions for the maintainer (product or security-model trade-offs)

1. **Q1. Network boundary.** On Kubernetes the sandbox has a network interface whose only allowed
   destination, by NetworkPolicy, is its kernel's link port; today it has no interface at all.
   The guarantee then rests on the CNI, verified by the active probe at start and every 10 min.
   Accept this as equivalent? (Recommended: yes; there is no cross-node transport without a
   network, and pods/attach or port-forward through the API server are not data paths.)
2. **Q2. Sandbox identity.** Recommended: the pod proves itself with a bound ServiceAccount token
   (audience `capybara-sandbox`) checked by TokenReview, so no secret is ever written to the API
   server. Alternative: a one-time credential over `pods/attach` stdin, closest to today, but one
   API server stream per lane start and `pods/attach` RBAC. Which?
3. **Q3. Fair share across replicas. Ruled (coordinator, 2026-12-21): yes for v1.** The Engine
   guard guarantees each live replica `limit ÷ live replicas`. v1 on Kubernetes ships the
   namespace quota with demand-before-prewarm only (one busy replica can take the whole quota).
   The per-replica guaranteed share (a Redis-held per-replica reservation) is v2 item V1 (§10),
   kept, not dropped.
4. **Q4. Laptops. Dropped from v1 (maintainer direction, 2026-12-21):** personal mode is not
   isolated (§6); admitting Docker Desktop's `root:root` socket is a deferred non-goal (§11).
5. **Q5. Latency. Ruled (coordinator, 2026-12-21):** accepted as a documented difference **only
   after it is measured** in the acceptance (§9 dev step 7 and final step 2): cold start p50/p95
   and steady call latency against the Engine path on the same workload. Kubernetes nodes run a
   100 ms CFS period (the Engine path moved to 10 ms in #1519) and pod cold starts take seconds.
   No threshold or timeout is loosened for the Kubernetes backend.
6. **Q6. Engine default profile.** Make `runsc` on the existing Compose Engine the recommended
   single-host setup and keep the dedicated userns Engine as the alternative, or drop the
   dedicated Engine entirely before 0.1.0 (simpler, but RHEL 8 hosts then need gVisor)?
7. **Q7. Admission policy. Ruled (coordinator, 2026-12-21):** require Kubernetes ≥ 1.30 with
   ValidatingAdmissionPolicy. No Kyverno/Gatekeeper alternative in v1.
8. **Q8. ACK runtime.** ACK has no gVisor; its sandbox runtime is `runv` (VM). Is `runv` an
   accepted boundary for the final acceptance (recommended: yes, a VM boundary is stronger than
   gVisor's), and is a dedicated Sandboxed-Container node pool an acceptable operator requirement?

## 11. Non-goals for v1 (deferred)

- **Docker Desktop.** Admitting Docker Desktop's `root:root` socket (for isolation or for Docker
  conversation sandboxes), a single-user host acknowledgement, and any Docker Desktop specific
  checks. Deferred by the maintainer's direction (former Q4).
- **A laptop isolation path.** No macOS / Windows gVisor setup script, no Linux-laptop profile
  support or testing beyond what scenario A already gives.
- **ACK serverless pods (ECI).** Their NetworkPolicy path was not confirmed (§5.13).
- **Per-replica guaranteed quota share.** v2 task V1 (Q3).
- **`device-kubernetes`.** Its own spec (D1); v1 clusters use E2B and own devices.

## AGENTS.md rules touched

- **Extensions:** each revision still runs under its own grant, isolated or full access, with no
  in-process fallback; failed isolation refuses activation on both backends (every §5.11 check
  fails closed); revocation still kills (link first, then pod delete).
- **Multi-replica discipline:** no process-memory state beyond a replica's own lanes; the Lease
  renewal is a replica-local timer over the replica's own record (bounded, idempotent, stopped on
  shutdown); the sweep is a `@LockedInterval` in `WorkerModule`; shared state lives in the API
  server and PG.
- **Sandboxes:** "never publish the socket proxy on a host address" keeps holding for the engine
  backend; the Kubernetes backend has no socket proxy and its link port is admitted only from the
  sandbox namespace. Review every command and outside write, fail closed, kill on abort: unchanged.
- **Config:** new `extensionHost.isolation.backend` and `…kubernetes.*` fields, `platformOnly`,
  not hot; the engine fields move under `…engine` (adding-config, `docs/config.md` regenerated).
- **Tests:** the new fake API server joins `@capybara-hq/testing`; live k3s tests run only with
  their env var set.
- **Language:** the personal-mode notice (P1) is UI text through i18n in zh and en; the zh copy
  says 平台 and 智能体 (`pnpm check:i18n`).
- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
