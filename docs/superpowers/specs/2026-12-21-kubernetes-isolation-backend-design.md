# Runtime and Deployment: personal mode, Compose and Kubernetes

Revision 4, amended 2026-12-22 for shared Engine state. This design supersedes the scope of revision 3 (#2462).
See the [delivery plan](../plans/2026-12-21-kubernetes-isolation.md).

| Deployment | Start | Extension execution | Conversation device |
| --- | --- | --- | --- |
| Personal (§6) | One command on a laptop | No isolation backend. Each untrusted revision needs explicit full access for each reviewed realm. | The owner's laptop through a separate opt-in connection |
| Dedicated Linux host (§4) | Docker Compose | gVisor on the Compose Engine | device-docker on the same Engine under gVisor |
| Self-managed Kubernetes (§5) | Helm with a NetworkPolicy-enforcing CNI | gVisor on a sandbox node pool | device-kubernetes on the same backend under gVisor |

The last two rows describe the target. A deployment selects one sandbox backend. Extension
lanes and devices share its runtime and launch infrastructure while retaining separate grants,
resource policies, credentials and cleanup evidence. The lane API in §3 does not confer device
authority. Device operations still pass through the provider transport and its guard (§4.3, §7).
A failed isolation check never selects personal mode. ACK and VM runtimes are deferred.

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
| **A. Dedicated server** (one Linux machine) | **Yes**, with the dedicated userns Engine, guard + HAProxy, hostPath stage dir, `MemTotal` budget, `setup.sh` (RHEL 8 family tested). | Engine backend with **both runtimes** for now: `runsc` on the Compose Engine (opt-in single Engine; EL9-class and current Debian/Ubuntu hosts) and today's dedicated userns Engine (the default, and the only path on EL8, which cannot run runsc). E5 retires it after qualification (§4.1). | Yes: device-docker through device-engine-guard (`runc` by default, `runsc` with `--oci-seccomp`); E2B; own device. | Paired device-docker requires gVisor on the shared Engine (§4.3). |
| **B1. Kubernetes, self-managed** | **Only by bolting a Docker host onto each node**: a dedicated Engine per kernel node outside the kubelet, a DaemonSet guard with `hostPath` socket and stage dir, a budget hand-computed from allocatable memory, slice weights the kubelet does not know (README.md:2574-2613). | **Kubernetes backend**: one pod per lane in a dedicated namespace, RuntimeClass `capybara-gvisor`, created by the kernel through the API server; no Docker, no hostPath (§5). | **No in-cluster provider.** device-docker needs a Docker Engine (Docker-in-Docker is privileged); E2B works with internet egress. | **`device-kubernetes`**: conversation sandboxes as pods on the same launcher, with a per-device egress proxy pod and a PVC file system (§7). E2B and own device unchanged. |
The reference Helm chart (§8) targets B1. §5.13 records future managed-cluster constraints.

### Personal mode (one-command trial)

| Scenario | Extension isolation | Conversation sandboxes |
| --- | --- | --- |
| **Laptop** (macOS / Windows with Docker Desktop, or Linux) | **Not isolated, by design** (§6). Third-party extensions run only after an explicit full-access approval per extension; trusted (bundled, verified official) extensions run as everywhere. Unchanged from today, stated plainly in the status card. | The own-device path (`capybara-device`). Docker devices on Docker Desktop stay refused (`root:root` socket, README.md:92, :1915): deferred non-goal (§12). |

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
| `engine` | A dedicated server (scenario A) | `runsc` on the Compose Engine, or runc + userns on a dedicated Engine (until E5, §4.1) | The guard (unchanged role), now also checking the runtime |
| `kubernetes` | Self-managed Kubernetes (B1) | RuntimeClass `capybara-gvisor` (handler `runsc`) | The API server: Pod Security Admission `restricted` + a ValidatingAdmissionPolicy, plus the kernel's own checks |

Both keep: the kernel builds every request, the sandbox holds no secret it did not get from the
kernel for this lane, all egress is brokered, fail closed when any check fails.

## 3. The backend interface

`IsolatedLanes` keeps calling one function; the host picks the backend from config once.

```ts
/** One isolated sandbox per lane. Implementations: EngineBackend (today), KubernetesBackend. */
interface SandboxBackend {
  readonly kind: "engine" | "kubernetes";
  /** Only for implementations sharing a Unix socket directory with the multiplexer. */
  readonly stagingDir?: string;
  /** Readiness as named checks (the isolation status card); never throws. */
  probe(): Promise<SandboxProbe>;
  /** Start one lane's sandbox. Throws ExtensionSandboxCapacityError / ExtensionSandboxError. */
  start(options: SandboxStartOptions): Promise<ExtensionSandbox>;
  /** Capacity as the replica sees it (admits per class), or undefined if the backend has none. */
  capacity(): CapacityView | undefined;
  /** Replica start: sweep what this deployment's dead replicas left (idempotent, multi-replica safe). */
  sweep(): Promise<void>;
  /** Stop the capacity reader before draining lanes. */
  stop(): void;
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

### 4.1 Runtimes on a dedicated server

**Decided (Q6, maintainer with the coordinator's amendment), then amended (2026-12-21, after
#2456 was parked):** `runsc` on the Engine Compose already uses is the target single-host path.
The guard creates sandboxes with `HostConfig.Runtime: "runsc"` and requires the Engine's `/info`
`Runtimes.runsc` with `runtimeArgs` exactly `["--oci-seccomp"]` (path-registered; Moby refuses a
path combined with `runtimeType` or options), the same test the device guard runs
(README.md:1864). No userns requirement, so no second daemon, no `daemon.json` userns, no
separate data root, bridge or slice. The guard keeps its fixed request, labels, budget and sweep.

- **Transition.** EL8 lacks the required kernel and systemd support (#2456). E1 retains the
  dedicated userns Engine as an explicit configuration during rollout. E5 removes it after
  shared-Engine pairing (E3) and successful runsc qualification on an Alibaba Cloud Linux 4
  test host (§10). There is no automatic runtime fallback.

- **Single Engine is opt-in.** Keep the two-Engine layout as the default through E4.
  Shared device pairing requires E3 and E3b. A successful pairing alone cannot qualify
  extension startup. E5 remains gated on both hosts.
- **No #2456 dependency.** #2456 (device-engine guard SELinux support) is parked by the
  maintainer. Extension isolation never used AppArmor or SELinux facts (today: seccomp + userns),
  so E1 needs none: it requires runsc with exact `--oci-seccomp` and refuses an Engine that applies
  SELinux labels (runsc rejects a nonempty OCI `SelinuxLabel`, `runsc/specutils/specutils.go`
  L183-192 at 55fa8001; parked design core#2458).

#### Shared Engine state amendment (2026-12-22)

The maintainer accepts one administrator provisioning step on the single Linux host.
Follow the [shared runsc deployment design](../../deploy/shared-runsc-state.md) for the
installation record, checks, storage budget, migration and rollback. This amendment applies
only to the opt-in shared Compose Engine. Preserve the dedicated userns path, Kubernetes
transport, personal mode, dual guards and exact runtime arguments.

**Reason.** E4 on Ubuntu 24.04 with Docker 29.1.3 and the containerd snapshotter saw a
proxy 502 on `5022cddae`. The daemon rejected explicit `rprivate` bind sources under
DockerRootDir, including the local named volume mountpoint. The same synthetic v1.44
request outside that root passed create. Neither diagnostic established start or socket
access. A subsequent start returned HTTP 400 with cause still unknown. Keep it open.

In Moby [29.1.3](https://github.com/moby/moby/tree/docker-v29.1.3),
[Subpath requires API 1.45](https://github.com/moby/moby/blob/docker-v29.1.3/daemon/server/router/container/container_routes.go#L646-L650).
Even there, the [volume parser](https://github.com/moby/moby/blob/docker-v29.1.3/daemon/volume/mounts/linux_parser.go#L97-L115)
rejects BindOptions. The [temporary fd bind](https://github.com/moby/moby/blob/docker-v29.1.3/daemon/volume/safepath/join_linux.go#L23-L54)
pins a selected entry, but [only binds set NonRecursive](https://github.com/moby/moby/blob/docker-v29.1.3/daemon/volumes_unix.go#L72-L92).
The [final OCI mount](https://github.com/moby/moby/blob/docker-v29.1.3/daemon/oci_linux.go#L594-L621)
uses rbind for that temporary view without explicit rprivate. ReadOnly and NoCopy cannot
express the required policy. Keep the fixed bind contract and API version.

- Precreate a protected, quota-bounded tree outside daemon data roots. Mount it once into
  the guard at the same absolute path. Serving roles see only its stage child and read-only
  installation evidence. Keep stage and vaults on one guard mount for socket rename.
- Require fresh local identity checks before recovery, sweep, readiness and each mutation.
  Verify the deployment generation and Engine identity. Fail closed on mismatch, including
  after restart or scale changes. Prove UID and GID mapping, traversal and effective
  modes before activation. Missing mandatory host sources prevent Docker from starting
  the affected container at all. A local verification failure in a running role blocks
  only that replica's isolation work. Keep its unrelated jobs and healthy replicas running.
- **Maintainer ruling, 2026-12-22.** Retain automatic restart. The trusted administrator
  keeps mounts stable during operation and stops affected consumers before changes.
  The guard rechecks at startup and before operations. The maintainer accepts that a
  container cannot continuously detect a privileged host remount. No new resident service.
- Apply the [E1c contract](../../deploy/shared-runsc-contract.md) to readiness, startup
  inventory, terminal lists, attachment, cross-owner cleanup, deletion and recovery.
  Recheck deployment, generation and ownership at the operation. Use full IDs once
  known and bind uncertain cancellation to the original grant and create intent.
  Require two independent projects on one Engine to survive each other's restart and sweep.
- Bind only the verified package directory, RPC socket and optional PG lane socket.
  Require read-only, nonrecursive, explicit `rprivate` binds and stable inode identities.
  No parent, volume, shared propagation, new runtime flag or broader write permission.
- Budget both bytes and inodes for all staging replicas, retained vaults and simultaneous
  extraction. Reserve both resources before the first stage write, including PG socket
  creation. Bind private scratch names to durable grants. Sync namespace changes
  before releasing or transferring credit. Bound work without a fixed replica limit.
  Keep authenticated RPC and PG usability as release gates. A requirement for
  continuous independent host monitoring, new trust or reduced deployment support goes
  back to the maintainer before implementation.

### 4.2 In-sandbox checks under runsc

The entry's `user_namespace` check (remapped `uid_map`) does not hold under gVisor with
`hostUsers` default. The guard passes the profile in PID 1's argv (it already passes the limits);
under `runsc` the entry replaces `user_namespace` with `sandbox_kernel` (a positive gVisor
signal, pinned during task E2: gVisor's `/proc/version` and the Sentry's synthetic `dmesg`, with a
gVisor release → uname table: `4.4.0` before gVisor ee08a593ac, `4.19.0-gvisor` after) and
keeps every other check. Cgroup reads under gVisor come from its emulated cgroupfs; task E2
verifies the limits it reports equal the host's and, where they do not, the guard's own
post-create `inspect` of `HostConfig` is the authority (the guard already refuses an Engine
create with `Warnings`).

### 4.3 Pairing with device-docker

The device guard's peer probe compares the device Engine with the isolation Engine and refuses
when they are the same daemon (paired mode, compose overlay comment). With one Engine they
**are** the same daemon by design. The probe must then require that both run `runsc`
(isolation sandboxes and devices) rather than distinct daemons; the pairing record keeps the
Engine identity. Owner: the device line; task E3 writes the delta to
[Engine pairing](2026-12-12-device-engine-pairing-design.md). Until E3 passes, a single Engine refuses paired
device-docker and the two-Engine layout stays the default (§4.1).
The [shared runsc amendment](2026-12-12-device-engine-pairing-design.md#2026-12-22-amendment-for-apparmor-on-a-shared-runsc-engine)
allows an absent daemon AppArmor fact only for verified shared runsc pairing.

## 5. The Kubernetes backend (scenario B1)

### 5.1 Objects and RBAC

The operator installs these with the reference chart (§8, `isolation.*` values) once, with
cluster-admin. The kernel's own ServiceAccount then needs nothing cluster-wide except TokenReview
and `get` on a few named objects for the readiness checks (§5.11) and the cluster identity (§7.5).

| Object | Purpose |
| --- | --- |
| Namespace `capybara-sandboxes` (configurable), labels `pod-security.kubernetes.io/enforce=restricted`, `…/enforce-version=latest` | Holds only sandbox pods and their Leases |
| ServiceAccount `capybara-sandbox` in it, `automountServiceAccountToken: false`, **no RoleBindings** | Identity of sandbox pods; its tokens open nothing at the API server |
| RuntimeClass `capybara-gvisor` (handler `runsc`), with `scheduling.nodeSelector`/`tolerations` for the sandbox node pool and `overhead.podFixed` | Puts sandboxes on nodes that have the runtime; overhead counts in scheduling and quota |
| PriorityClasses `capybara-sandbox-demand`, `capybara-sandbox-prewarm`, same value, `preemptionPolicy: Never` | Only quota scopes (§5.8); never preempt a live lane |
| ResourceQuota `sandboxes` (pods, `limits.memory`, `limits.cpu`) and `prewarm` (scoped to the prewarm class, ¾ of each) | The node budget's replacement |
| LimitRange | Rejects a pod without limits (defence in depth) |
| NetworkPolicies (§5.7) | Deny all; sandbox → owning kernel's link port only |
| ValidatingAdmissionPolicy + Binding `capybara-sandbox-shape` (§5.3) | The guard's fixed request, enforced by the API server |
| Role in the sandbox namespace for the kernel SA: `pods` create/get/list/watch/delete; `leases` create/get/list/update/delete; `resourcequotas` get/list/watch | Everything the kernel does |
| ClusterRole: `tokenreviews` create | Verifying sandbox identity (§5.4) |
| ClusterRole, read-only by `resourceNames`: `runtimeclasses` get (the configured sandbox and device classes); `namespaces` get (`kube-system`, the sandbox and device namespaces); `validatingadmissionpolicies` and `validatingadmissionpolicybindings` get (the chart's policies and bindings) | The `runtime_class` and `admission_policy` checks (§5.11), the device transport's `attest` (§7.2), the cluster identity (`kube-system` UID, §7.5) and the namespace claim |

No `pods/exec`, `pods/attach`, `secrets`, `configmaps`, `services` or anything outside the
namespace except `get` on the named objects above. A stolen kernel SA token can therefore only
create pods that pass §5.3: the pinned runtime image in the sandbox runtime with no egress except
kernel link ports.

### 5.2 The pod

One pod per lane, named `capybara-ext-<sandboxId>`, created by the kernel with exactly:

- `runtimeClassName` from config; `priorityClassName` demand or prewarm; `restartPolicy: Never`;
  `serviceAccountName: capybara-sandbox`; `automountServiceAccountToken: false`;
  `enableServiceLinks: false` (no service env vars); `hostNetwork/PID/IPC: false`;
  `shareProcessNamespace: false`; `hostname: extension`; `dnsPolicy: None` with
  `dnsConfig.nameservers: [127.0.0.1]` (no resolver: the sandbox has nothing to resolve);
  `terminationGracePeriodSeconds: 0`; `ownerReferences` → this incarnation's Lease (§5.9).
- Image `<runtime image>@sha256:<digest>` (the same reviewed runtime index the release pins),
  `imagePullPolicy: IfNotPresent`, optional `imagePullSecrets` from config.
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
built-in kube-router. Hence the
active probe in §5.11, which refuses isolation when the policy does not hold.

### 5.8 Resources and capacity

- **Classes.** The same table, as `limits`: `standard`/`control` 192 MiB / 500m, `stream` 384 MiB /
  1000m, overridable per class in config (today's guard env vars move to
  `extensionHost.isolation.kubernetes.classes`). RuntimeClass `overhead` adds the runtime's own
  cost on top (gVisor Sentry, VM).
- **CPU period.** The kubelet's CFS period is 100 ms unless the node pool sets
  `cpuCFSQuotaPeriod` (alpha gate). The 10 ms period that fixed tail
  latency on the Engine (#1519) is therefore not available; the acceptance runs measure it (Q5).
- **Swap.** Guaranteed pods get no swap under any `NodeSwap` setting.
- **PIDs and files.** Kubernetes has no per-pod PIDs or ulimit field. The entry sets
  `RLIMIT_NOFILE 128` and `RLIMIT_CORE 0` for the worker before exec (a small exec wrapper; lowering
  needs no privilege) and `RLIMIT_NPROC 32` for UID 10001; the node pool's kubelet
  `podPidsLimit` is the outer bound. Task K2 verifies each
  under gVisor; where a limit does not hold, the check fails closed.
- **Node budget → ResourceQuota.** The scheduler places pods by requests on the sandbox node pool;
  the cluster autoscaler may grow it. The namespace quota bounds the deployment's total. A create
  refused for quota (403 `exceeded quota`) maps to `ExtensionSandboxCapacityError` `budget`
  (memory/CPU) or `sandboxes` (pod count); a pod still `Pending` / `Unschedulable` past the launch
  wait (5 s demand, as today, configurable) is deleted and maps to `launches`. `capacity()` reads
  the quota's `status.used` / `hard` through a watch (no polling per lane) for the existing gauge
  and the scale-up skip.
- **Demand before prewarm.** The `prewarm` quota caps prewarmed pods at ¾ of the total, as the
  guard does with slots. Per-replica fair share (the guard's `limit ÷ live supervisors`) is not
  reproduced in v1 (Q3, ruled); it is v2 item V1 (§11).
- **Launch concurrency.** Per replica, at most `maxConcurrentLaunches` pod creates in flight
  (default 8) and a client-side API rate limit, to protect the API server; the kubelet and
  scheduler bound the rest.

### 5.9 Lifecycle, kill and sweep

- **Start:** create Lease if absent → create pod (`dryRun` never) → watch it to `Running` and its
  link `hello` → hand over package, then RPC. Abort before ready deletes the pod.
- **Stop / kill / revocation:** `close()` first **destroys the link** (the entry SIGKILLs the
  worker and exits on link loss, as it does on stdin EOF today, so the extension loses every
  brokered capability at once, before any API call), then `DELETE pod` with `gracePeriodSeconds:
  1` (graceful, never a force delete: with 0 the API object can vanish while containers still
  run) and a UID precondition. A failed delete raises `ExtensionSandboxUnconfirmedCleanupError`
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
runtime's positive signal (`sandbox_kernel`: gVisor; pinned in task K2). `user_namespace` is not required: the runtime is the
boundary, and `seccomp` is checked as "filter present" where the runtime reports it (runsc needs
`--oci-seccomp` in the containerd runtime options, as for devices).

### 5.11 Readiness (the isolation status card)

`probe()` runs, read-only, in order, with the existing card's semantics:

| Check | How |
| --- | --- |
| `api_access` | `SelfSubjectAccessReview` for each verb of §5.1 |
| `runtime_class` | RuntimeClass exists, handler equals `runsc` |
| `admission_policy` | Dry-run (`dryRun=All`) creates of three non-conforming pods (no runtime class, a hostPath volume, a foreign image) are each **refused** by the API server |
| `network_policy` | A probe pod (same shape, `probe` mode) tries the kernel's link port (must connect), a second kernel port that is not allowed, the API server's Service IP and the metadata address (must all fail); run at start and every 10 min by the sweep job, result in PG |
| `image` | The probe pod ran the pinned digest (`status.containerStatuses[].imageID`) |
| `postgres_socket` | Unchanged (upstream config) |

Before admitting the first sandbox, require a successful active NetworkPolicy precheck.
The presence of policy objects alone proves nothing. A missing, failed or stale result blocks
new isolated launches. Device admission requires its own positive and negative controls (§7.4).
Never substitute runc or full access on failure.

### 5.12 Multi-replica

Each replica serves its own lanes and listens on its own link port; pods dial their owner's pod
IP, never a Service, so no load balancer can hand a lane to another replica. Shared state is the
API server's (pods, Leases, quota) and PG (probe results); nothing in process memory beyond the
replica's own lanes, which is today's model. HPAs may scale kernel pods freely; the connection
limit formula counts kernel pods as before.

### 5.13 Deferred managed-cluster notes (outside v1)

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

From a published release checkout with Docker Compose available, run `./docker/personal.sh`
in a POSIX shell on a laptop. The first acceptance target is macOS with Docker Desktop (P2).
The command starts local dependencies, migrations, bootstrap, kernel roles and web. It requires
no hand-edited environment file, host daemon changes, sudo, sandbox runtime or model API key.

- Publish only the web endpoint on loopback. Use a dedicated Compose project and private local
  state. No service mounts the Docker socket or starts a device guard, sandbox proxy or isolation
  daemon. Leave isolation unconfigured. Refuse a remote Docker target or conflicting deployment.
- Generate deployment identity and secrets once with owner-only permissions. Use the existing
  file-secret mechanism. Print the localhost setup URL and how to find the private setup token
  file. Keep credentials out of arguments, URLs and logs. Setup still creates the super admin
  and first org interactively.
- Wait for readiness with a deadline. Report failed prerequisites, port conflicts and unhealthy
  services with recovery steps and a nonzero exit. Re-running resumes the same deployment,
  retaining data, grants and keys. Refuse inconsistent state instead of regenerating lost keys.
  Document stop and restart without deleting volumes.
- After setup, guide the user through the reviewed model-fake path and an `echo:hello` turn.
  Connecting the laptop as an own device is optional and requires separate owner consent.
  The launcher never grants device access or approves third-party extensions.
- **Third-party extensions run with full access, or not at all.** With no isolation backend
  configured, a third-party revision activates only after an explicit full-access approval of
  that revision (per extension, per realm), as today. Trusted revisions (bundled pins, verified
  official marketplace packages) run as in every deployment.
- **What a full-access approval trusts.** The revision runs in the kernel process: it can read
  everything the kernel can (the master key, the database as the kernel's login, every org's
  data, every stored credential) and reach any network the laptop reaches. The approval is
  trusting the extension's author with the whole deployment. That is acceptable on a single-user
  laptop holding the user's own data; it is not a mode for a shared or enterprise deployment.
- **Optional local device access** goes through `capybara-device` (the own-device path),
  under its own consent and approval rules. Docker devices on Docker Desktop stay refused (the
  `root:root` socket); E2B works where the laptop reaches it.
- **Visible.** The isolation status card and the extension review page name the mode: "Personal
  mode: extensions are not isolated; approving full access trusts the extension with this whole
  deployment." Wording goes through i18n (zh: 平台, 智能体 rules apply). P1 uses the existing
  `not_configured` state. A configured backend with failed checks shows the failure.
- **No "dev isolation".** A runc sandbox on Docker Desktop shares the VM kernel with the kernel
  containers and PostgreSQL, so an escape reaches every secret; calling it isolated would be
  wrong. A Linux laptop owner who wants isolation can follow scenario A's `runsc` profile, but
  that is not a supported or tested path in v1.

## 7. Conversation sandboxes on Kubernetes (`device-kubernetes`, v1)

The cluster needs a server-side device without privileged Docker-in-Docker.
`device-kubernetes` runs each device as a pod on the launcher of §5, and is co-owned with
the device line: this line owns the launcher and the cluster objects, and the device line owns the
provider's device semantics (allocations, stops, OperationRules, the agent protocol). Each step
below names its counterpart in the Docker transport
([Docker production transport](2026-12-19-docker-production-transport-design.md)), whose rules
it keeps.

### 7.1 Shape

- **The plugin.** `@capybara-hq/plugin-device-kubernetes` in `capybara-hq/plugins`, a
  `device-provider@2` revision that runs **isolated** (no full-access fallback). Like
  device-docker's isolated placement, the child relays prepared steps and never holds cluster
  credentials: the kernel's `kubernetesTransport` (`sandbox/provider-transports/kubernetes.ts`, a
  `DeviceTransport` like `dockerTransport`) derives every name, label and body from the bound
  device under the org scope.
- **The namespace.** A second sandbox namespace, `capybara-devices`, separate from extension
  sandboxes (different RBAC: devices need `pods/exec`, `persistentvolumeclaims`; extension lanes
  never do). PSA `baseline` enforced, with `restricted` as warn and audit (the device image
  contract v2 runs the device container as root inside the sandbox with exactly CHOWN, KILL,
  SETGID and SETUID, which `restricted` forbids); its own ValidatingAdmissionPolicy (§7.3) pins
  the exact shape; ResourceQuota and default-deny NetworkPolicy. Details:
  [device-kubernetes addendum](2026-12-21-device-kubernetes-addendum.md).
- **The device pod** `cap-device-<deviceId>-<generation>`: the reviewed `capybara-sandbox` image by
  digest, the device RuntimeClass (`capybara-gvisor` only), the profile's CPU and memory
  as Guaranteed limits, the device's PVC at the workspace path, the agent tree pinned by digest
  (`agentDigest`), no ServiceAccount token, `enableServiceLinks: false`, no DNS except through the
  egress proxy. Labels carry `deploymentId`, `allocationId`, `deviceId`, `generation`.
- **The egress proxy pod** `cap-device-<deviceId>-egress`: the reviewed `capybara-sandbox-egress`
  image, configured with the device's committed rules and network fence (as the Docker C4b proxy).
  It is a separate pod, not a sidecar: NetworkPolicy applies to a whole pod, so a sidecar would
  share the device's network and could be bypassed.
- **The file system** is a PVC per device (`createFileSystem` / `destroyFileSystem`) on the
  configured StorageClass. The transport rounds
  `diskMb` up to the class's minimum and reports the real size; a NAS class is the alternative
  where small disks matter.

### 7.2 Steps (the Docker transport's methods)

| Method | Docker today | Kubernetes |
| --- | --- | --- |
| `createFileSystem` / `destroyFileSystem(ByName)` | volume create / delete | PVC create / delete (UID precondition) |
| `create` | container + internal network + egress container | egress proxy pod, then device pod; `bind` commits the pod UID as `resourceId` |
| `suspend` / `resume` | stop / start | delete the device pod (PVC kept) / create a new pod of the next generation; `settle` as today |
| `exec`, `startBackground`, `backgroundStatus`, `backgroundTail`, `kill` | one short attached exec of the agent with a stdin frame | one short `pods/exec` of the agent over the API server's WebSocket exec protocol (`v5.channel.k8s.io`), same frame and size limits |
| `readFile`, `writeFile`, `stat`, `list`, `scan` | agent exec | agent `pods/exec`, same |
| network republication (`publicNetwork`, `networkFence`) | recreate the egress proxy | recreate the egress proxy pod with the new rules; the device pod has no path out while it is absent |
| `destroy(ByName)` | container + network delete | device pod, egress pod and the device's NetworkPolicy delete |

Every send re-reads the namespace's facts (RuntimeClass handler, VAP binding present, the probe
result in PG) through the transport's `attest`, the counterpart of the device guard's attest:
fail closed on any missing fact.

### 7.3 Admission

The device namespace's ValidatingAdmissionPolicy enforces, for device pods: the device runtime
class, the sandbox image digest, no token, the PVC as the only persistent volume and the agent
mount read-only, the exact security context (root only on the device container; drop ALL plus
CHOWN, KILL, SETGID, SETUID; no privilege escalation; read-only root; seccomp RuntimeDefault; no
host access), the configured gVisor class only (refused on runc, on any class outside the
configured set and when missing, even if everything else matches), requests equal to limits, the
`capybara.dev/device` labels; for egress pods: the egress image digest and its fixed shape. The
same dry-run probes as §5.11 verify the policy is in force.

### 7.4 Network

- Default deny in `capybara-devices`.
- A per-device NetworkPolicy: the device pod may reach only its own egress proxy pod (by the
  `deviceId` label), on the proxy port.
- Egress proxy pods may reach the internet except the closed classes and `deniedCidrs` (an
  `ipBlock` with `except`, the metadata addresses included); the proxy itself still enforces the
  rules, as on Docker. Private hosts still need grants, and sandbox loopback stays open (inside the
  pod).
- The kernel reaches device pods only through `pods/exec` on the API server, so no ingress rule
  is needed. The §5.11 network probe runs here too (device → anything but its proxy must fail).

### 7.5 Ownership, stops and sweep

Devices outlive replicas, so they are not owned by a replica Lease. They follow the device
ledger as Docker and E2B do: allocations, create intents with a lost-reply adopt, `bind`,
`StopTarget.transport.kind` gains `"kubernetes"` (with `engineId` = the cluster's identity, the
`kube-system` namespace UID, recorded at enrollment like the Engine pairing record), and
`verifyStop` is "the pod with that UID is gone" (404 or a different UID). The orphan sweep lists
pods and PVCs by the deployment label and deletes those with no live allocation, after the same
grace as Docker's.

### 7.6 RBAC (kernel ServiceAccount, `capybara-devices` only)

`pods` create/get/list/watch/delete, `pods/exec` create, `persistentvolumeclaims`
create/get/list/delete, `networkpolicies` create/get/list/delete (per-device policy only; the VAP
restricts their shape too), `resourcequotas` get/list/watch. Read the device policy parameter
ConfigMap by name only for the comparison in the device addendum §4.1.

### 7.7 What the device line decides

Inside the remit of the device line (recorded in its own plan, not here): the agent protocol over
`pods/exec`, stop obligations and evidence, suspend semantics on a PVC, the cleanup credential
model, and the device-kubernetes plugin's config fields. This spec fixes only the cluster objects,
admission, network and the transport's place in the existing design.

## 8. A reference deployment for Kubernetes

H1 (#2469) provides the chart base at `docker/helm/capybara`. H2 adds the sandbox objects.

### 8.1 Helm, not kustomize

**Helm.** Reasons: enterprise operators consume charts; the chart
needs real conditionals (isolation on or off, the runtime class per platform, the device
namespace, optional Ingress, external or file-mounted secrets), which kustomize expresses only as
overlay sprawl; migrations need ordering before a rollout (a pre-install / pre-upgrade hook Job);
and one chart can be published as an OCI artifact to GHCR and mirrored to ACR. Kustomize users
can still `helm template` the chart.

### 8.2 Contents

`docker/helm/capybara/` (next to the Compose files, so the AGENTS.md repository map's `docker/`
row changes in place and the line budget does not grow):

- **Roles:** Deployments `api`, `worker`, `gateway`, `web` with the probes, `startupProbe`,
  `terminationGracePeriodSeconds: 45`, CPU requests and the shutdown budget of README.md:2514-2572;
  Services; optional HPAs (`api`, `web` on CPU, `worker` on CPU as the first approximation);
  PodDisruptionBudgets; `gateway` fixed at two or more replicas.
- **Migrations:** a hook Job (`pre-install,pre-upgrade`) running `capybara migrate`, then
  `capybara bootstrap`, with `db.migrationUrl` given only to this Job (AGENTS.md config rule).
  Optional `capybara admin create --if-none` from a Secret.
- **Configuration:** a ConfigMap with the kernel's YAML; secrets (master key, database URLs, the
  caller secret, extension credentials) **only from existing Secrets mounted as files** (the
  kernel reads secrets from mounted files since #2454), never generated or stored by the chart.
  H1 uses `secretKeyRef` for extension credentials until K2 adds file support and H2 switches over.
- **Network:** NetworkPolicies: `api` only from `web` (and the extension-routes ingress if
  configured); `gateway` webhook route from the ingress; the link port from the sandbox namespace
  (§5.7). `http.trustProxy` set to match.
- **Isolation (when `isolation.enabled`):** the §5.1 objects (namespace, PSA labels, sandbox SA,
  RuntimeClass reference or creation, PriorityClasses, quotas, LimitRange, NetworkPolicies, VAP and
  its parameter ConfigMap, Roles, the TokenReview ClusterRole) and, when `devices.enabled`, the §7
  device namespace objects. Cluster-scoped objects are gated by `isolation.installClusterObjects`
  so a platform team can apply them separately.
- **Not included:** PostgreSQL, Valkey and object storage. Enterprises bring managed ones (RDS,
  Tair/Redis, OSS). The acceptance installs test instances from a test-only kustomization under
  `docker/helm/test/`, never shipped as part of the chart.
- **Images by digest:** every image reference in values is `repository@sha256:…`; the release
  workflow writes the release's digests into the packaged chart.

### 8.3 CI

A new job `helm` (PR, by diff: runs when `docker/helm/**`, the kernel config schema or the
isolation manifests' sources change; full on `main`):

- `helm lint` and `helm template` for a value matrix (isolation off; gVisor; devices on;
  HPAs on; external secrets) piped into `kubeconform` against the Kubernetes 1.30 and latest
  schemas;
- a check (`check:helm-chart`) that every rendered image is pinned by digest, no rendered Secret
  object exists, `db.migrationUrl` appears only in the hook Job, and the rendered VAP's CEL denies
  the spec's fixture pods (bad runtime class, hostPath, foreign image, missing labels) and admits
  the kernel's own pod builder output (the same fixtures the K2 unit tests use). Proven red first
  with violating fixtures, listed in `tools/checks/README.md`;
- a `helm-smoke` job on `main` and nightly (not on PRs: it needs a VM-sized runner): k3s with
  runsc on the runner, install the chart with model-fake, run the §10 dev steps 2–4. Described in
  `tools/ci/README.md` and `affected.ts`.

The chart is released with core (same version), as an OCI chart to GHCR, in
`.github/workflows/release.yml`.

## 9. Config

Before 0.1.0, so the shape changes directly:

```yaml
extensionHost:
  isolation:
    backend: engine | kubernetes
    image: "sha256:…"            # engine: local image ID; kubernetes: digest of the pinned reference
    engine:                       # today's fields, moved
      url: http://extension-engine-proxy:2375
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

```yaml
devices:
  kubernetes:                      # the kernel's kubernetesTransport (§7); the plugin has no cluster fields
    namespace: capybara-devices
    runtimeClass: capybara-gvisor
    storageClass: sandbox-block
    egressDeniedCidrs: []          # on top of the proxy's closed classes
```

All fields `platformOnly`, not hot. Both read in-cluster credentials only (the kernel pod's own
SA token); no kubeconfig field. The Helm chart (§8) renders all of them from its values.

## 10. Acceptance plan

**Personal (P2).** On a clean Mac with Docker Desktop, start with the single command in §6.
Check loopback-only publication, absent socket mounts and guard services, private files and
redacted output. Complete setup and the model-fake turn without a device. Verify refusal of an
unapproved third-party revision and separate laptop consent. Stop and repeat the command,
confirm the same deployment and conversation, then exercise port conflict and missing-key
failures on a disposable copy. No startup step may widen a grant.

**Dedicated server (E4a and E4).** Run on an Alibaba Cloud Linux 4 test host and a current Ubuntu
host. The maintainer has reassigned load1 and load3 for E4a and E4 only. Never use load2,
prod or dev for acceptance. Before E1 implementation, [E4a](../plans/2026-12-21-kubernetes-isolation.md#e4a-runtime-feasibility-before-e1)
must establish actual start and bidirectional synthetic RPC and PG with unchanged runtime
arguments independently of the proposed changes. After implementation follow the [E4 plan](../plans/2026-12-21-kubernetes-isolation.md#e4-shared-engine-acceptance)
on both hosts. Require actual start, synthetic socket exchanges and real RPC and PG lanes,
then conformance, isolation, lifecycle, load and paired-device checks. Keep dedicated
`setup.sh precheck` and `preflight` for the legacy two-Engine comparison on an AppArmor host.

**Dev cluster: self-built k3s with gVisor** (a disposable VM on the Mac or a host the maintainer
gives):

1. k3s single node + one agent labelled `capybara.dev/sandbox=true`, tainted; runsc installed,
   containerd handler `runsc` with `--oci-seccomp`; kube-router NetworkPolicy on.
2. Install Capybara with the reference chart (§8): test PostgreSQL (TLS), Valkey and SeaweedFS
   from `docker/helm/test/`, then `helm install` with isolation and devices on. The migrations Job
   runs first; every role becomes ready.
3. Status card: all checks `ok`. Then break each guardrail in turn and see the matching check
   fail and isolated starts refuse: delete the VAP binding; switch the CNI policy off (or apply an
   allow-all egress policy); delete the RuntimeClass; change the image digest; remove TokenReview
   from the ClusterRole.
4. Function: the existing isolated conformance suites (model provider, channel, object store,
   connector, web-fetch) against the k3s-backed kernel; a third-party fixture extension with
   `ctx.db`, `ctx.net`, policy hooks.
5. Adversarial: from inside an extension sandbox (fixture extension running arbitrary commands):
   no DNS, no metadata, no API server, no other kernel port, no other sandbox; fork bomb stops at
   32; allocation OOM-kills only that pod; `nofile` 128; package dir not writable.
6. Lifecycle: revocation kills within one grant epoch (link destroyed, pod gone); kill -9 a
   kernel pod and see its pods gone within 70 s (Lease expiry + GC); scale kernel 1 → 3 → 1
   under load with no leaked pod; quota exhausted gives `budget` refusals, prewarm capped at ¾;
   `helm upgrade` to a new image digest with lanes live.
7. Measure, on the same workload on both backends: cold start p50/p95 and steady call latency
   of the Kubernetes backend (100 ms CFS period) against the Engine path (10 ms, from E4). The
   difference is documented only after this measurement (Q5); no threshold or timeout is
   loosened.
8. Conversation sandboxes (`device-kubernetes`): an agent runs commands, background tasks and file
   operations in a device; suspend / resume keeps the workspace; from inside the device, nothing but the egress proxy is
   reachable and the proxy refuses private ranges and metadata without a grant; stops produce
   evidence; killing a worker replica mid-command leaves no orphan after the sweep; deleting a
   device leaves no pod, PVC or NetworkPolicy.

## 11. Task outline (for the plan)

Grouped by scenario; the plan holds dependencies, waves, owners and risk tiers.

| # | Scenario | Task | Risk |
| --- | --- | --- | --- |
| T0 | all | Docs: fix README.md:2608 (§1.3; #2463) | docs |
| B1 | A + B | `SandboxBackend` interface; `sandbox.ts` behind it as `EngineBackend`; `PgLaneAttachment`; no behaviour change | normal |
| E4a | A | Before E1, prove actual start and synthetic RPC and PG exchanges with fixed arguments | feasibility |
| E1c | A | Independent review of shared guard identity, lifecycle and write-ahead storage contract before consumers | high |
| E1 | A | After E4a and E1c, guard `runsc` runtime next to the userns Engine (runtime check, `HostConfig.Runtime`, refuse SELinux labelling), single Engine opt-in, one-time administrator provisioning outside DockerRootDir, verified private binds (§4.1) | high |
| E2 | A | Entry profiles (`sandbox_kernel`, cgroup authority under runsc) | high |
| E3 | A | Pairing probe delta for one Engine (device line co-owns) | high |
| E4 | A | Ubuntu and Alibaba Cloud Linux 4 runsc start, synthetic and real UDS, lifecycle and pairing (§10) | acceptance |
| E5 | A | Remove the dedicated userns Engine after E3 and E4 | normal |
| C1 | B | Minimal in-house Kubernetes API client (in-cluster auth, strict parsing, watch, WebSocket exec) and `startFakeKubernetes` in `@capybara-hq/testing` | high |
| K1 | B | Link protocol: TLS listener, TokenReview auth, link secret, streams; entry bridge; `fetch` init mode | high |
| K2 | B | `KubernetesBackend`: pod builder, create/watch/delete, capacity from quota, Lease ownership, sweep job; entry rlimits and the `kubernetes` profile checks | high |
| K3 | B | `probe()`: access review, runtime class, dry-run admission, network probe pod | high |
| H1 | B | Helm chart: roles, migrations hook Job, config, file-mounted secrets, probes, NetworkPolicies, HPAs, PDBs | normal |
| H2 | B | Chart isolation and device objects (§5.1, §7): namespaces, PSA, VAPs, quotas, RBAC, NetworkPolicies | high |
| H3 | B | CI: `helm` job, `check:helm-chart` (red first), `helm-smoke` on main/nightly, chart release | normal |
| DK1 | B | `kubernetesTransport` device steps over `pods/exec`, egress proxy pod, PVC, per-device NetworkPolicy, stops and sweep (co-owned with the device line) | high |
| DK2 | B | `@capybara-hq/plugin-device-kubernetes` in `capybara-hq/plugins`, isolated placement, catalog marking | high |
| K4 | B1 | k3s + gVisor acceptance (§10); docs "Isolated extensions on Kubernetes" and "Kubernetes" rewritten around the chart | acceptance |
| P2 | personal | One-command launcher and laptop acceptance (§6, §10) | high |
| P1 | personal | Name personal mode on the isolation status card and the extension review page (§6), zh and en | normal |
| V1 | B (v2) | Per-replica guaranteed share of the sandbox quota (Q3) | v2 |

Tests: unit tests for the pod builders, the VAP CEL (evaluated against fixture pods), quota error
mapping, Lease sweep decisions, the device step bodies; integration tests against the fake API
server (pods, leases, quota, TokenReview, PVCs, NetworkPolicies, exec); live tests on k3s only when
`CAPYBARA_TEST_K8S_KUBECONFIG` is set.

## Decisions (resolved)

All eight questions are closed. Implementation follows the plan.

| # | Question | Decision | By |
| --- | --- | --- | --- |
| Q1 | Network boundary on Kubernetes | **Accepted**: a NetworkPolicy that admits only the kernel's link port, plus the active CNI probe at start and every 10 min (§5.7, §5.11). Device pods get the same, with their egress proxy as the only destination (§7.4). | maintainer |
| Q2 | Sandbox identity | **Bound ServiceAccount token** (audience `capybara-sandbox`) checked by TokenReview; no secret written to the API server (§5.4). | maintainer |
| Q3 | Fair share across replicas | **v1**: namespace quota with demand before prewarm. The per-replica guaranteed share is v2 task V1, kept. | coordinator |
| Q4 | Docker Desktop socket | **Out of v1**: personal mode is not isolated (§6); deferred non-goal (§12). | maintainer direction |
| Q5 | Latency | **Documented difference only after measurement** (cold start p50/p95, steady latency, same workload, against the Engine path); no threshold loosened (§10). | coordinator |
| Q6 | Single-host runtime | Compose Engine with runsc for both workloads and one administrator state provisioning step. Retire userns after E3 and E4 (§4.1). | maintainer |
| Q7 | Admission policy | **Kubernetes ≥ 1.30 with ValidatingAdmissionPolicy**; no Kyverno/Gatekeeper in v1. | coordinator |
| Q8 | ACK runtime | Deferred together with ACK acceptance (§5.13). | maintainer |

## 12. Non-goals for v1 (deferred)

- **Docker Desktop.** Admitting Docker Desktop's `root:root` socket (for isolation or for Docker
  conversation sandboxes), a single-user host acknowledgement, and any Docker Desktop specific
  checks. Deferred by the maintainer's direction (former Q4).
- **A laptop isolation path.** No macOS / Windows gVisor setup script, no Linux-laptop profile
  support or testing beyond what scenario A already gives.
- **ACK serverless pods (ECI).** Their NetworkPolicy path was not confirmed (§5.13).
- **Per-replica guaranteed quota share.** v2 task V1 (Q3).

## Planning notes (errata after rev 3, 2026-12-21)

Rulings recorded in the line's ledger after the spec merged; the sections above are amended to
match.

- **E1 implementation follows E4a and independent E1c review.** E4 verifies the complete chain.
- **E5 follows E3 and E4** (§4.1). Qualify on Alibaba Cloud Linux 4 and Ubuntu.
- **E1 is independent of #2456** (parked); it refuses SELinux-labelling Engines instead.
- **Single shared runsc Engine is opt-in**; the two-Engine layout stays the default through E4.
- **E3 covers both workloads.** Preserve both guards and separate authorization.
- **Device namespace PSA `baseline`** + the device VAP pinning the exact root + four-capability
  shape on gVisor only, with dry-run refusal and positive-control probes (upheld by
  1847c618). The [device-kubernetes addendum](2026-12-21-device-kubernetes-addendum.md) is the
  authority for the device protocol on pods.
- **No force delete** of sandbox pods (§5.9: grace 1; devices: graceful delete, kubelet-confirmed).
- **Cluster-scoped reads by name** (§5.1): the readiness checks and the cluster identity need
  `get` on the named RuntimeClasses, namespaces and admission policies; the ClusterRole grants
  exactly those by `resourceNames`, never `list` or `watch`. The client verbs land with K3 / DK1.
- **Extension-config credentials** use `secretKeyRef` env vars in the chart until K2 adds their
  `_FILE` form; H2 then mounts them as files.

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
  their env var set; new unit and container tests join their checked-in lists.
- **Device access and sandboxes (`device-kubernetes`):** providers bound for life; only verified
  brokers isolate: here the kernel-built `kubernetesTransport` on a gVisor or VM runtime, never
  runc; per-call `OperationRules` for write roots and network; private hosts need grants; sandbox
  loopback open; review every command and outside write, fail closed, kill on abort; dependent
  stops owed transactionally through the existing device ledger.
- **CI and checks:** the new `helm` job runs by diff on PRs (chart, config schema and isolation
  manifest sources) and in full on `main`; `helm-smoke` runs on `main` and nightly only (needs a
  VM-sized runner); `check:helm-chart` is proven red first; both documented in
  `tools/checks/README.md`, `tools/ci/README.md` and `affected.ts`.
- **Repository map:** the chart lives under `docker/helm/`, so AGENTS.md's `docker/` row changes in
  place (line budget unchanged).
- **Plugins:** `@capybara-hq/plugin-device-kubernetes` is a new official plugin in
  `capybara-hq/plugins`; core tests still load no official plugin but `model-fake`.
- **Language:** the personal-mode notice (P1) is UI text through i18n in zh and en; the zh copy
  says 平台 and 智能体 (`pnpm check:i18n`).
- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
