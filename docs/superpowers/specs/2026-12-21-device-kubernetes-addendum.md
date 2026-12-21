# Device protocol addendum: conversation sandboxes on Kubernetes (`device-kubernetes`)

For the Kubernetes isolation line (task DK1a), 2026-12-21. This is the device line's addendum to
[Isolation backends](2026-12-21-kubernetes-isolation-backend-design.md) §7 (revision 3). It covers
the items §7.7 leaves to the device line:
- the agent frames over `pods/exec`;
- stop obligations and evidence;
- suspend on a PVC;
- the cleanup credential;
- the cluster identity at enrollment;
- the orphan sweep;
- the plugin's config fields.

It maps every `DockerWork` method and every `DockerRoute` obligation of the
[Docker production transport](2026-12-19-docker-production-transport-design.md) onto Kubernetes,
or refuses it explicitly. Written against core `main` at `121b3fa42` and plugins `main` at `ecbb0726`.
Design only: DK1 (core) and DK2 (plugins) implement it.

The Docker design's rules hold unless this document says otherwise: the image contract v2 (§2.4),
names derived from the bound device, closed request templates with validated answers, attest
before every send, the device ledger, owed stops as outbox rows, and fail closed.

## 1. What changes, and why

| Docker relies on | Kubernetes has instead | So |
| --- | --- | --- |
| The `device-engine-guard`, the only path to the socket: it measures the Engine, attests, mirrors the ACL and is the authority for the create body (§2.2) | The API server, reached over TLS pinned to the cluster CA with the kernel ServiceAccount's own token. RBAC limits verbs to `capybara-devices` (spec §7.6). PSA plus the device ValidatingAdmissionPolicy (VAP) enforce the pod shape **before** anything runs (§3). | No guard process. The VAP and RBAC replace the guard's create rules and allowlist; the transport's own `attest` (§4) replaces the guard's measurement. The transport still builds every body and checks every answer itself, so a cluster whose VAP is missing still fails closed (§4.2). |
| The HMAC caller secret and the single-use nonce (S3) | The kernel's projected ServiceAccount token, re-read on rotation (C1); no other caller holds it | No caller secret for this transport. Sandboxes never get a token (`automountServiceAccountToken: false`, VAP). |
| Engine identity `engineTag` from `/info`, K and the peer probe (§2.3) | The `kube-system` namespace UID, read on every attest (§4.1). There is no isolation peer to compare: extension lanes and devices are separate namespaces under separate VAPs on one API server, not two daemons. | No K, no peer probe, no backup exclusion. Paired / device-only modes collapse to one mode (§4.3). |
| `inspect` of the created container **before** `start` | A pod starts as soon as it is scheduled; there is no "created, not started" state | The VAP admits only the fixed shape. The kernel re-reads the pod, checks the shape and the image digest the kubelet reports, and runs `version`, `harden` and `settle` **before** any work, file or network rule reaches it (§5.2). A pod that fails is deleted. Until then it holds no data and has no route out. |
| `pause` / `unpause` | Nothing that freezes a pod | Suspend deletes the pods and keeps the PVC; resume answers `"gone"`, and the kernel's existing recovery creates the next generation (§6). |
| Named volumes, whose first mount copies the image's directory owners | An empty PVC | A `layout` init container builds the state tree on the PVC before the device container starts (§5.3). |
| `PidsLimit`, `ShmSize`, tmpfs modes | No per-pod PID limit; `emptyDir` is mode 0777 | The agent sets `RLIMIT_NPROC` on every dropped command. The layout container fixes the modes of `/tmp` and `/run/cap` (§5.3, §5.4). |

## 2. Shape (decided here)

### 2.1 Objects per device

Names follow Docker's (§2.5), so stops, logs and fixtures read the same:

| Object | Name | Lifetime |
| --- | --- | --- |
| PVC (the file system) | `cap-device-<deviceId>` | `createFileSystem` → `destroyFileSystem` |
| Device pod (the instance) | `cap-device-<deviceId>-g<generation>` | `create` → `suspend` / `destroy` |
| Egress proxy pod | `cap-device-<deviceId>-egress` | with the device pod; recreated on republication |
| NetworkPolicy | `cap-device-<deviceId>` | with the device pod |

Every object carries these labels:
- `capybara.dev/owner=kernel`;
- `capybara.dev/deployment=<deployment.id>`;
- `capybara.dev/device=<deviceId>`;
- `capybara.dev/role=instance|egress|filesystem|policy`;
- `capybara.dev/allocation=<allocationId>` (on the PVC: the file system allocation);
- `capybara.dev/generation=<generation>` (pods only);
- `capybara.dev/fence=<fence>` (pods only);
- on the egress pod only, `capybara.dev/rules=<rules digest>`, as Docker's egress labels.

The VAP checks that the name's device id equals the `capybara.dev/device` label, so no pod can
take another device's name or selector.

**One PVC, three sub-paths.** Docker uses three volumes (`-ws`, `-skills`, `-state`). Here one
PVC holds the directories `ws/`, `skills/` and `state/`, mounted by `subPath`. ACK cloud disks
have a 20 GiB minimum, so three claims per device would triple the smallest device's disk.
- The device container never mounts the PVC root.
- The `layout` init container (§5.3) is the only one that sees the root, and it runs before any
  sandbox process exists.
- Kubernetes ≥ 1.30 (spec Q7) carries the subPath symlink fixes (CVE-2021-25741), and no sandbox
  process can reach the parent directory to swap a sub-path for a link.

`diskMb` is rounded up to the StorageClass's minimum, and `create` reports the provisioned size
(`status.capacity.storage`). A PVC whose bound size is below the request refuses.

### 2.2 The device pod

Built only by the kernel's pod builder (DK1), from the bound device under the org scope:

- `runtimeClassName` = `devices.kubernetes.runtimeClass`. Its handler must be `runsc` or a VM
  runtime (`kata*`, `runv`), never `runc` (§4.1).
- `restartPolicy: Never`, `automountServiceAccountToken: false`, `serviceAccountName:
  capybara-device` (a namespace SA with no bindings), `enableServiceLinks: false`.
- `hostNetwork`, `hostPID` and `hostIPC` are false; `shareProcessNamespace: false`;
  `hostname: device`.
- `dnsPolicy: None` with `dnsConfig.nameservers: [127.0.0.1]`, so the pod has no resolver. The
  proxy resolves names, as on Docker (§2.6, the load1 DNS ruling).
- `terminationGracePeriodSeconds: 5` (Docker's `STOP_SECONDS`).
- `priorityClassName: capybara-device`, with `preemptionPolicy: Never`.
- One container, `device`:
  - image `<sandbox image>@sha256:<digest>`, `imagePullPolicy: IfNotPresent`;
  - `command: ["/opt/cap/init"]`, which already reaps orphans and is safe as PID 1 when no
    `tini` runs in front of it (plugins `image/cap/init`);
  - `workingDir: /workspace`, `env: [LANG=C.UTF-8]`;
  - `securityContext`:
    - `runAsUser: 0`, `runAsGroup: 0`, `runAsNonRoot: false`;
    - `allowPrivilegeEscalation: false` (no-new-privileges);
    - `privileged: false`;
    - `readOnlyRootFilesystem: true`;
    - `capabilities: {drop: [ALL], add: [CHOWN, KILL, SETGID, SETUID]}`;
    - `seccompProfile: RuntimeDefault` (§5.5);
    - `procMount: Default`.
- One init container, `layout`: same image, same `securityContext`, `command:
  ["/opt/cap/supervisor", "layout"]` (§5.3).
- Volumes:
  - `fs`, the PVC. The device container mounts it by sub-path: `ws` at `/workspace`, `skills` at
    `/skills` (read-only), `skills` at `/opt/capybara/skills`, and `state` at
    `/var/lib/capybara`. `layout` mounts the root at `/mnt/fs`.
  - `tmp`: `emptyDir`, `medium: Memory`, `sizeLimit` as Docker's `/tmp` (half the memory, within
    [16 MiB, disk]).
  - `runcap`: `emptyDir`, `medium: Memory`, `sizeLimit: 8Mi`, at `/run/cap`.
  - `shm`: `emptyDir`, `medium: Memory`, `sizeLimit` as Docker's `ShmSize`, at `/dev/shm`.

  There is nothing else: no hostPath, no Secret, no ConfigMap, no projected token.
- Resources: `requests` = `limits` (Guaranteed QoS: no swap), taken from the profile's CPU and
  memory. `ephemeral-storage` request = limit = the memory-backed volumes plus 64 MiB for logs.
- `nodeSelector` and `tolerations` come only from the RuntimeClass's `scheduling`. The pod sets
  none itself.

**The pod runs as root: PSA `baseline` plus the VAP.** Ruled by the coordinator on 2026-12-21
and upheld by the line coordinator 1847c618. This corrects a defect in spec §7.1 and §7.3, which
said `restricted`.
- **Why root.** The contract's dispatchers must start as root, and `pods/exec` cannot pick the user
  per exec. So the device container runs as uid 0 with exactly Docker's four added capabilities,
  both of which PSA `restricted` forbids.
- **What `capybara-devices` enforces.** PSA **`baseline`**, which admits those four capabilities.
  `restricted` stays as `warn` and `audit`.
- **The VAP pins the exact shape** (§3):
  - `runAsUser: 0` only on the device and `layout` containers;
  - `drop: [ALL]` plus exactly `CHOWN`, `KILL`, `SETGID` and `SETUID`;
  - `allowPrivilegeEscalation: false`, `readOnlyRootFilesystem` and `seccompProfile:
    RuntimeDefault`;
  - `runtimeClassName` in the configured set, never `runc` and never missing;
  - no hostPath, no host namespaces, not privileged.
- **The egress pod** keeps a `restricted` shape, and the VAP checks it.
- **No boundary moves.** Root here is root inside gVisor's Sentry or the VM's guest kernel, never
  on the node. That is the maintainer's #2312 profile, which Docker devices run under `runsc`
  today.
- **Rejected:** a non-root agent. That is a contract v3, shared with E2B, and it breaks
  ptrace-by-construction (Docker §2.4).

### 2.3 The egress proxy pod

As Docker's `dockerEgressBody`:
- the pinned egress image by digest, `runAsUser: 1000`, `runAsNonRoot: true`, capabilities
  `drop: [ALL]`, no additions, `allowPrivilegeEscalation: false`, a read-only root;
- `seccompProfile: RuntimeDefault`, the same device RuntimeClass, no volumes and no token;
- limits 128 MiB and 500m.

That shape passes PSA `restricted` as well, and the VAP checks it. Its environment is
`egressEnv`'s (`MODE`, `PORT`, `SOCKS_PORT`, `FENCE`, `ALLOW_HOSTS`, `DENIED_CIDRS`), and the
labels carry the fence and the rules digest. Readiness is an **exec** probe running Docker's
`EGRESS_HEALTHCHECK` command (`wget … http://127.0.0.1:3128/healthz`). An exec probe needs no
network path from the kubelet, so the default-deny policy holds. The proxy gets a resolver: its
`dnsPolicy` is `ClusterFirst`, and the NetworkPolicy (§2.4) admits it to the cluster DNS pods on
port 53 only.

Routine choice: the proxy runs in the device RuntimeClass too. It parses traffic the sandbox
controls, and on ACK this doubles the VMs per device; `runc` is not offered.

### 2.4 Network (spec §7.4, made exact)

- `capybara-devices` has `default-deny` (Ingress and Egress, `podSelector: {}`), installed by
  the chart (H2).
- The per-device policy `cap-device-<deviceId>` (created with the pods, deleted with them):
  - selects the device pod (`capybara.dev/device=<id>`, `role=instance`): egress only to pods
    with `capybara.dev/device=<id>`, `role=egress`, on TCP `PORT` and `SOCKS_PORT`;
  - selects the egress pod: ingress only from that device pod on those ports. Egress goes to the
    cluster DNS pods (namespace `kube-system`, `k8s-app=kube-dns`) on UDP and TCP 53, and to an
    `ipBlock` `0.0.0.0/0` (and `::/0` where the cluster has IPv6) with `except` = the closed
    classes (loopback, RFC 1918, CGNAT `100.64.0.0/10`, link-local, `169.254.169.254` and
    Alibaba's `100.100.100.200`, multicast, reserved) plus `devices.kubernetes.egressDeniedCidrs`.
- The proxy still checks every resolved address itself (Docker §2.6). The CNI policy is the outer
  layer. The proxy layer is still the one that makes "private hosts need grants" hold.
- Proxies cannot reach each other: pod IPs are private and fall in `except`, the counterpart of
  `enable_icc=false`. A cluster whose pod or Service CIDR is not private must list it in
  `egressDeniedCidrs`. The network probe (§4.2) catches a missing entry.
- A per-call proxy address, as on Docker: for each command the kernel reads the egress pod's
  `status.podIP` from the same read that checks its fence label, and sets `HTTP_PROXY` and
  `HTTPS_PROXY` to `http://<ip>:<port>`. A missing pod, a pod that is not Ready or a missing IP
  refuses before the command is sent. There is no Service and no name fallback.
- Policy programming is asynchronous in every CNI. The transport waits for the egress pod to be
  Ready, then for the device pod to be Ready, and only then runs `settle`. The network probe
  (§4.2) proves enforcement out of band; a single create does not.

### 2.5 Declarations (the transport's, as Docker §2.1 / Must fix 8)

| `owner` | `outsideSandbox` | `privateHosts` | `egressAllowlist` | `hostServices` | services |
| --- | --- | --- | --- | --- | --- |
| false | false | false | true | false | none (`capability_missing`) |

The host replaces the child's declarations with this set, and a revision that claims more is
refused at admission. `privateHosts` stays false because the CNI `except` blocks private ranges
outright, and a per-grant policy hole is not designed yet. Services, `openStream`, `privateHosts`
and the in-place network update are outside v1 (parity with Docker's first ship). They are a
scope item the coordinator raises at the phase 2 milestone (§11), not part of DK1 or DK2.

## 3. Admission: what replaces the guard's create rules

The device VAP `capybara-device-shape` (H2 renders it, DK1's builder fixtures prove it) is the
guard's create allowlist (Docker §2.2) moved into the API server:

| Guard rule (Docker) | VAP rule (Kubernetes) |
| --- | --- |
| `Image` exactly one pinned reference | Device and `layout` containers: the sandbox digest from the parameter ConfigMap. Egress: the egress digest. No other container, no ephemeral containers. |
| `Runtime` `runsc` (paired) | `runtimeClassName` is present and is in the configured set from the parameter (the gVisor class, or ACK `runv`). Missing, `runc` or any other class is denied. The RuntimeClass's handler is checked by the transport's attest (§4.1), because CEL cannot read another object. |
| `CapDrop ALL`, `CapAdd` exactly the four agent caps | Device and `layout`: `drop == ["ALL"]`, `add` is exactly `{CHOWN, KILL, SETGID, SETUID}`. Egress: no `add`. |
| `ReadonlyRootfs`, `no-new-privileges`, `Privileged: false` | `readOnlyRootFilesystem: true`, `allowPrivilegeEscalation: false`, `privileged` unset or false, on every container |
| `User: "0"` only for the agent | `runAsUser: 0` only on the device and `layout` containers; the egress container runs as 1000 and non-root |
| Mounts only `cap-device-<id>-…` volumes | Exactly the volumes of §2.2. The only PVC is `cap-device-<id>` with the pod's own device id, mounted by the sub-paths and modes of §2.2 (`/skills` read-only). Egress pods have no volumes. |
| tmpfs options | `emptyDir` with `medium: Memory` and a `sizeLimit`, under the listed names only |
| No ports, no host namespaces | No `hostPort`, `hostNetwork`, `hostPID` or `hostIPC`; `shareProcessNamespace` false; no `hostAliases` |
| Labels | The `capybara.dev/*` labels of §2.1 are present, and the name's device id equals the label |
| (no counterpart) | `automountServiceAccountToken: false`, the `capybara-device` SA, `enableServiceLinks: false`, `dnsPolicy: None` on device pods, `requests == limits` |
| Network create rules | The VAP also binds `NetworkPolicy` objects: a policy named `cap-device-<id>` may select only pods with `capybara.dev/device=<id>` and may only add the shape of §2.4 (no namespace selector except `kube-system` DNS, the fixed `ipBlock` `except` superset) |
| PVC create rules | PVC: the configured StorageClass, `ReadWriteOnce`, no `dataSource` / `dataSourceRef` (no cloning another device's disk), the labels |

PSA `baseline` (enforce) sits under the VAP as the coarse layer: it denies privileged pods, host
namespaces, hostPath and capabilities outside its list, even with the VAP binding deleted. The
VAP narrows that to the one shape.

The kernel builds the same shape and checks it on its side (DK1 golden tests). H2's check runs the
rendered VAP's CEL against DK1's builder output (admitted) and against a violating fixture per
row (denied). It includes the named fixtures of §4.2: a device pod that conforms in every other
way is denied when its `runtimeClassName` is `runc`, is outside the configured set, or is
missing.

## 4. The route and its attest (what replaces `DockerRoute`)

### 4.1 `KubernetesRoute`

```ts
/** Supplied only by the host. Every request goes to the in-cluster API server through the C1
 * client (CA pinned, the kernel SA token). attest reads the cluster facts live; nothing is cached
 * across calls. */
interface KubernetesRoute extends InspectionOrigin {
  readonly origin: string;   // "kubernetes:<namespace>"
  attest(signal: AbortSignal): Promise<KubernetesProof>;
  /** One closed request template; strict JSON answer, bounded size. Never redirects. */
  send(request: KubeRequest, signal: AbortSignal): Promise<unknown>;
  /** One short pods/exec (§5.1): one stdin frame in, the demultiplexed stdout out. */
  exec(pod: { name: string; uid: string }, argv: readonly string[], stdin: Buffer,
       signal: AbortSignal): Promise<Buffer>;
  bind(allocationId: string, resourceId: string, signal: AbortSignal): Promise<boolean>;
  secret(key: "imagePullSecret"): string | undefined;   // the Secret name only, never its bytes
}
interface KubernetesProof extends InspectionOrigin {
  readonly runtimeHandler: "runsc" | `kata${string}` | "runv";
  readonly policyInForce: true;
}
```

**The attest's facts** (read live before the first send of a call, and again after its last
send, as Docker does; any missing or malformed fact refuses with `device.unavailable` before a
send):

| Fact | How | Replaces |
| --- | --- | --- |
| Cluster identity | `GET /api/v1/namespaces/kube-system` → `metadata.uid` equals the enrollment row's `cluster_uid` (§7) | `engineTag` from `/info` |
| `deploymentId` | `deployment.id` equals the row's | same |
| Runtime | `GET RuntimeClass <runtimeClass>` → `handler` in {`runsc`, `kata*`, `runv`}; `runc` or anything else refuses. The created pod's `runtimeClassName` must equal the configured one (§5.2). | `Runtimes.runsc` + `--oci-seccomp` |
| Admission in force | `GET ValidatingAdmissionPolicy capybara-device-shape` and its binding exist, the binding's `validationActions` contains `Deny` and its parameter ConfigMap's digests equal the revision's pinned images | the guard's create rules |
| Probe fresh | The last device dry-run and network probe result in PG (§4.2) is `ok` and at most 20 min old (two probe periods) | the guard being on the only path |
| Namespace | `capybara-devices` carries `pod-security.kubernetes.io/enforce=baseline` (or stricter), with `warn` and `audit` set to `restricted` (§2.2) | — |
| Images | No pre-pull, so no `imagesReady`. The kubelet pulls by digest. The created pod's `status.containerStatuses[].imageID` must name the pinned digest before any work (§5.2) | pinned images present |

The cluster-scoped reads need a read-only `ClusterRole`, restricted by `resourceNames`:
`namespaces` `get` [`kube-system`], `runtimeclasses` `get` [the configured one],
`validatingadmissionpolicies` and `validatingadmissionpolicybindings` `get`
[`capybara-device-shape`]. The parameter ConfigMap is `get` in `capybara-devices` by name. This
is an addition to spec §7.6, handed to H2.

The attest costs four GETs and one PG read, twice per call. That is in line with Docker's two
`/info` reads plus the probe. The K4 load run measures it against the API server's limits. The
facts are never cached in process across calls (multi-replica rule).

### 4.2 Probes (spec §7.3, §7.4)

The `@LockedInterval` probe job in `WorkerModule` (K3's job, extended with device steps) runs at
start and every 10 min, and stores its result in PG:
- **dry-run admission:** `dryRun=All` creates in `capybara-devices`, each **refused** by PSA
  `baseline` or by the VAP. Each fixture is the conforming device pod (or egress pod, PVC,
  policy) with exactly one change:

  | Fixture | Change | Refused by |
  | --- | --- | --- |
  | `runtime-runc` | `runtimeClassName` names a class whose handler is `runc` (the chart's probe class `capybara-probe-runc`) | VAP |
  | `runtime-foreign` | `runtimeClassName` outside the configured set | VAP |
  | `runtime-missing` | no `runtimeClassName` | VAP |
  | `cap-extra` | `add` gains `SYS_ADMIN` (outside baseline) | PSA and VAP |
  | `cap-baseline-extra` | `add` gains `NET_RAW` (inside baseline, outside the four) | VAP |
  | `privilege-escalation` | `allowPrivilegeEscalation: true` | VAP |
  | `privileged` | `privileged: true` | PSA and VAP |
  | `host-path` | an added `hostPath` volume | PSA and VAP |
  | `host-namespace` | `hostPID: true` (and `hostNetwork`, `hostIPC` as separate fixtures) | PSA and VAP |
  | `root-egress` | the egress pod with `runAsUser: 0` | VAP |
  | `image-foreign` | a device container image outside the pinned digest | VAP |
  | `token-mount` | `automountServiceAccountToken: true` | VAP |
  | `pvc-other-device` | the device pod mounts another device's PVC | VAP |
  | `policy-other-device` | a NetworkPolicy `cap-device-<id>` selecting another device's pods | VAP |

  A fixture that is **admitted** fails the probe;
- **network:** a probe device and its egress pod (the same builders, a probe device id). From the
  device, anything but its proxy must fail: another proxy, the kernel's pods, the API server's
  Service IP, cluster DNS, the metadata addresses and a public address directly. Through its
  proxy, a private and a metadata destination must be refused, and a public one admitted when
  the probe runs in `open-public`;
- **result:** a failure keeps every Kubernetes device `device.unavailable` (the attest's "probe
  fresh" fact).

### 4.3 Modes and placement

Docker has two modes (paired, device-only) because the device Engine could also host the
isolation Engine. Here there is one: the revision runs **isolated** (spec §7.1, no full-access
fallback), and the kernel dispatches every work method to `kubernetesTransport` through the 5.1b
broker. There is no in-process `host.no-isolation` placement for `device-kubernetes`. A deployment
without the Kubernetes isolation backend cannot activate it, and the refusal is
`isolation_unavailable`. The `effective` resolver maps the exact name
`@capybara-hq/plugin-device-kubernetes` (verified publisher proof, archive integrity) to this
transport, and the reserved name refuses mixed transports, as Docker and E2B do.

## 5. The agent over `pods/exec`

### 5.1 One short exec per agent call (replaces Docker's attached exec)

Docker's six steps (§2.7) become one WebSocket upgrade:

1. `GET /api/v1/namespaces/capybara-devices/pods/<name>/exec?container=device&stdin=true&stdout=true&stderr=true&tty=false&command=/opt/cap/supervisor&command=<subcommand>[&command=<id>…]`
   with `Sec-WebSocket-Protocol: v5.channel.k8s.io`. Any other negotiated subprotocol refuses
   before the frame is sent (`v5` carries the stdin close; Kubernetes ≥ 1.30).
2. Write one stdin frame (channel 0): 4-byte length plus canonical JSON, capped at
   8 MiB + 64 KiB, as today. Then close stdin (the `v5` close signal on channel 0).
3. Read stdout (channel 1) to the single `result` frame. The reply is capped at `REPLY_MAX`
   (2 × the frame limit), with the same framing and canonical parse as `decodeAgentReply`.
   stderr (channel 2) is diagnostics only, capped at 64 KiB and never parsed.
4. Read the status (channel 3). A `Success`, or a `Failure` with reason `NonZeroExitCode`, is the
   process exit. Anything else, a close before `result`, or a second `result` is a transport
   failure (§8).
5. Close.

- **Before the upgrade**, the transport checks the pod by name: `metadata.uid` equals the bound
  `resourceId`, `deletionTimestamp` is unset and the phase is `Running`. The exec URL names the
  pod by name only, and the API server has no UID precondition on exec, so the post-exec attest
  re-reads the UID: a pod replaced in between makes the outcome unknown, never "ran".
- **argv** carries only the subcommand and opaque ids: tags, staging ids and relay ids. The
  Kubernetes audit log records the request URI at every level, so nothing else ever goes in the
  query. Commands, environment, secrets (`secretEnv`, `secureInput` → `stdin`) and file bytes
  travel only on stdin. Audit levels never record exec stream data.
- **Limits:**
  - the 60 s call deadline (`ISOLATED_UNARY_DEADLINE_MS`) for the whole upgrade and the
    exchange;
  - frame limits as Docker's;
  - at most `devices.kubernetes.maxConcurrentExecs` streams per replica (default 64, Docker's
    guard cap per replica incarnation); over the cap the call refuses with
    `DeviceRequestNotSentError` and is never queued;
  - per device, `sandbox.maxConcurrentCommands` as today.

  A command never holds a stream: `exec` and `background.start` start it detached under the root
  supervisor, as on Docker.
- **Path:** kernel → API server → kubelet → the runtime's exec. All three are the trusted
  control plane, as dockerd is on Docker. The bytes are the same frames, so the plugins'
  contract tests cover both transports.

### 5.2 Readiness of a new pod (replaces "inspect before start")

`create` sends nothing to the pod until all of these hold, in order:
1. The create response's spec deep-equals the built pod: the API server may add defaults only in
   the allowlisted fields (`nodeName`, `tolerations` from the RuntimeClass, `schedulerName`,
   `dnsConfig` as sent, and the default `securityContext` fields). Any other field refuses and
   deletes the pod.
2. The pod is watched to `Running` within the launch wait (`devices.kubernetes.launchWaitMs`,
   default 120 s, which covers a first pull). `Unschedulable` past the wait is deleted and maps to
   a capacity error. `ErrImagePull` deletes the pod and refuses with the image named.
3. `status.containerStatuses[device].imageID` and the `layout` init container's `imageID` end in
   the pinned digest. `layout` exited 0.
4. `bind(allocationId, pod.uid)` commits the pod UID as `resourceId`. On Docker the bind follows
   the container create directly (a 64-hex ID check in `DockerAllocations`); here it follows the
   create response, with a lowercase UUID check, before step 2's watch admits anything. The file
   system binds `(fs allocationId, "cap-device-<id>")` after its PVC is read, as Docker binds its
   volume name.
5. Through exec, in Docker's order (`docker.ts` create): `settle` with `live: []`, then `harden`,
   then `version` (digest and contract). Any refusal deletes the pod. Only then is work admitted;
   the egress pod already runs the call's rules.

A pod that fails any step is deleted (graceful, UID precondition) and the create fails. Before
step 5 the pod holds no kernel data. Its egress pod already runs the call's own rules, and no work
has reached the device.

### 5.3 `layout`: the state tree on an empty PVC (contract addition, plugins)

Docker named volumes copy the image's directory owners on first mount (Docker §2.6, "Agent
placement"), and every root verb checks those owners (`check_owned_dir`). A PVC starts empty. A
new root subcommand `layout` (image contract v2, additive, plugins DK2) runs as the init
container with the PVC root at `/mnt/fs`:
- **Creates what is missing** under `/mnt/fs`, through `O_NOFOLLOW` directory descriptors:
  - `ws` (1000:1000 0755);
  - `skills` (root 0755);
  - `state` with `cmd` (root 0755), `cmd/spool` (root:sandbox 0750), `stops` (root 0755),
    `root` and `root/staging` (root 0700), and `svc` (capybara-svc 0700);
  - the per-slot directories, as the image creates them today.
- **Verifies** everything that exists. A link, a special file, or a wrong owner or mode on a
  directory refuses with `layout_invalid`; the pod fails, and so does the create.
- **Fixes the memory volumes:** `/run/cap` becomes root 0755 and `/tmp` 1777. `emptyDir` is
  created 0777, and `ensure_incarnation` refuses a non-0755 `/run/cap`. `layout` mounts both
  volumes for that.
- **Refuses root squash:** a StorageClass that squashes root (common NFS / NAS defaults) fails
  the `chown`, and `layout` refuses with `layout_unsupported`. The device page names the
  StorageClass. Block classes (ACK ESSD, local-path, Ceph RBD) are the documented default.

`layout` carries `agentDigest` in its frame like every root verb. With no exec stream, its frame
comes from the container's args: `["/opt/cap/supervisor", "layout", "<agentDigest>"]`, the one
root verb whose digest is in argv (not secret, and checked before anything is written). On Docker
`layout` is never called.

### 5.4 Limits the pod spec cannot express

- **PIDs.** Docker's `PidsLimit: 1024`. Kubernetes has no per-pod field. The supervisor sets
  `RLIMIT_NPROC` (soft = hard = 1024) on every command and service it drops, before `execve`
  (contract addition, plugins). That bounds the sandbox uid inside the sandbox kernel on every
  runtime. The node pool's kubelet `podPidsLimit` is the outer bound, documented and recommended
  (ACK custom kubelet parameters). K4 / K5 run the fork bomb.
- **Memory, swap and CPU:** Guaranteed limits; no swap.
- **`/tmp` and `/dev/shm`:** `emptyDir` `sizeLimit`, charged to the pod's memory limit as tmpfs is
  on Docker.

### 5.5 seccomp

Docker sends an inline profile (the default minus `ptrace`, `process_vm_readv` and
`process_vm_writev`), as defence in depth only. What protects the dispatchers is that they are
never dumpable, plus the self-probe (Docker §2.6). Kubernetes can only reference a `Localhost`
profile as a file on each node, which managed node pools do not allow. Decision: `RuntimeDefault`
in v1. `version` reports `Seccomp` from `/proc/self/status`. The kernel requires mode 2 when the
handler is `runsc` (which needs `--oci-seccomp`, spec §5.10) and records it for VM handlers,
where the VM is the boundary and Kata's guest seccomp may be off. The ptrace self-probe still runs
on every incarnation and refuses on any success.

## 6. Lifecycle and the `DockerWork` methods

### 6.1 Suspend and resume on a PVC

Kubernetes cannot freeze a pod, so suspend is a stop that keeps the files:
- **`suspend`** (exclusive lease) deletes the device pod, the egress pod and the device's
  NetworkPolicy, gracefully with UID preconditions (§6.3). It answers once the device pod reads
  404 or carries a different UID. The PVC stays.
- **`resume`** never creates a pod. It reads the device pod by name. A 404 or a different UID
  answers `"gone"`, and `SandboxService`'s existing recovery (a suspended instance resumed to
  `gone`) creates the next generation on the kept file system: a new allocation, a new create
  intent, `bind` of the new pod UID, `restarted: true`. A pod with the bound UID still present
  (a suspend that lost its reply) is deleted first, then `"gone"`.
- **What is lost:** every process. The tags that were live are covered by the pod-gone evidence
  (§6.3). Their records stay on the PVC, and the new incarnation's `settle` (`live: []`) and the
  watermark rules apply as after an E2B resume (Docker §2.4: "on E2B after a resume everything is
  already gone"). Owed kills against the old generation settle on that evidence, never by resuming
  for a kill.
- **Cost:** a resume is a pod start (scheduling, a VM boot on `runv`), not an unpause. K4 / K5
  measure it. `suspendIdle` keeps its timing.

### 6.2 Method map

| `DockerWork` method | Docker | Kubernetes |
| --- | --- | --- |
| `createFileSystem` | three volumes, labelled, `DriverOpts.size` only with a driver | PVC `cap-device-<id>` on `storageClass`, request = `diskMb` rounded up to the class minimum, labels. It waits for `Bound` only when the class binds `Immediate`; with `WaitForFirstConsumer`, binding happens at the first `create`. The disk limit is always enforced (the PVC size). |
| `destroyFileSystem` | delete three volumes | `DELETE` the PVC, with the UID precondition from the read that checked its labels; 404 is done. It refuses while any device pod mounts it (the kernel only destroys after the instance). |
| `destroyFileSystemByName` | by name, labels checked | the same, by the deterministic name, labels checked first |
| `create` | internal network, egress container, instance container, inspect, start, agent `version`, `harden`, `settle` | Read the PVC: missing → `FileSystemGoneError`, never an empty one. Then the egress pod (§2.3) under `identity.fence` and the NetworkPolicy, then the device pod (§2.2), then §5.2. A `create` that finds its own name already present adopts it only when the labels carry this allocation and fence (the lost-reply adopt); otherwise it refuses. |
| `suspend` | `pause` | §6.1 |
| `resume` | `unpause`, `harden`, `settle(live)` | §6.1: `"gone"`, or `"resumed"` only for a pod that was never suspended (bound UID, Running), and then `harden` and `settle(live)` as Docker |
| `exec` | agent `exec <tag>` (detached), then `status` / `tail` | Same verbs over §5.1. The proxy address comes from the egress pod's `podIP` (§2.4). Republication first, if needed (§6.4). |
| `startBackground` | agent `background.start <tag>` | same over §5.1 |
| `backgroundStatus` | agent `status <tag>` | same over §5.1 (untrusted reply, as Docker) |
| `backgroundTail` | agent `tail <tag>` | same over §5.1 |
| `kill` | agent `kill <tags>` | same over §5.1. If the pod with the bound UID is gone, the answer is every tag `stopped` with an empty `killed`. That holds only on the positive 404 / other-UID evidence of §6.3, the E2B rule for verified destruction. |
| `readFile` | agent `file.read` | same over §5.1 |
| `writeFile` | agent `file.write` (bytes in the frame) | same over §5.1 |
| `stat` / `list` / `scan` | agent `file.stat` / `list` / `scan` | same over §5.1 |
| `destroy` | egress container (by ID), instance container, network, by name | device pod, egress pod, NetworkPolicy, each by name with the UID precondition from the read that checked its labels and fence; graceful (§6.3); 404 is done |
| `destroyByName` | the same, from a name | the same; the name must parse as this device's deterministic name |
| skills sync | agent `skills.sync` (root, after hardening) | same over §5.1; `/skills` and `/opt/capybara/skills` are two sub-path mounts of one directory, which the agent's same-directory check verifies |
| `report`, `lowerCeiling` | child | child (unchanged) |
| `ensureService`, `stopService`, `serviceRequest`, `openStream` | `capability_missing` (F1) | `capability_missing` in v1 |
| `syncServiceNetwork` | deny-all snapshot | deny-all snapshot |
| `stopHostService` | refused | refused |

### 6.3 Stop evidence: graceful deletes only

The kernel **never force-deletes** a device pod. A pod `DELETE` with `gracePeriodSeconds: 0`
removes the API object at once, before the kubelet has killed the containers. A 404 after that
proves nothing. Every device pod delete is
`{gracePeriodSeconds: 1, preconditions: {uid}, propagationPolicy: Background}`. The object then
stays, with `deletionTimestamp` set, until the kubelet reports every container terminated and
removes it. A 404, or a pod of that name with another UID, after that is the positive evidence
that the sandbox (gVisor's Sentry or the VM) and every process in it are gone.

- **A pod stuck in Terminating** (its node unreachable) stays owed. This is the Kubernetes form
  of Docker's residual (§4: owed kills cannot be delivered while the attest refuses): commands
  run at most to their own in-sandbox timeout. The device page names the condition. An operator
  who force-deletes such a pod (`kubectl delete --force`) acts outside the model, as root on a
  Docker host does.
- **A node deleted from the API** lets the pod garbage collector force-delete its pods. That is
  the same trusted-operator boundary (a deleted node object is a drained or terminated VM in
  every supported setup). The design claims nothing against a cluster admin.

### 6.4 Network republication (Docker C4b)

The fence and rules live on the egress pod's labels. Before every rules-bearing call the
transport reads the egress pod and throws `StaleFenceError` when its fence is higher than the
call's. When the rules differ or the call's fence is higher, it republishes, **only under the
device's exclusive lease**, after `call.check()`:
1. delete the inspected egress pod by name **with its UID precondition** (the counterpart of
   Docker's delete-by-ID). A 409 precondition failure, or a 404 for that UID, stops with
   `StaleFenceError` and creates nothing;
2. wait for the 404 (graceful);
3. create the egress pod with the new rules and fence. An `AlreadyExists` means a newer holder
   won: `StaleFenceError`;
4. wait for Ready (the exec probe).

The lease is checked before the delete, before the create, after the create and after the
Ready wait, as on Docker. On a later failure the call deletes the pod it created, by its own UID
from its own create response, without the lease.

During the gap the device pod has no route at all: its NetworkPolicy admits only a pod with its
egress labels, and none exists. A new egress pod gets a new IP, so the next command reads it
fresh (§2.4). A running background command keeps its old `HTTP_PROXY` and fails closed. The
diverged-proxy rules (Docker §2.6: reads retry once, `exec` / `startBackground` / `writeFile`
settle `not_sent` with `NETWORK_CONSUMED_TEXT`, the metric
`capybara.device.network_republishes{outcome}`) carry over unchanged.

## 7. Enrollment and the cluster identity

- **Table** `device_kubernetes_enrollments`: a platform table with the same single-row
  constraint as `device_engine_pairings` (`singleton boolean PRIMARY KEY DEFAULT true CHECK
  (singleton)`), no `org_id`, no extension login grant. Columns:
  - `deployment_id`;
  - `engine_id` (uuid, minted at first enrollment, never changed);
  - `cluster_uid` (the measured `kube-system` UID);
  - `namespace`;
  - `generation`;
  - `enrolled_by` and `enrolled_at`.
- **`engineId` is minted, not the cluster UID** (a deliberate refinement of spec §7.5's wording).
  Every allocation, stop target and cleanup row carries `engineId`. When the cluster really
  changes (a rebuilt cluster, a restore into a new one), the old pods are gone. Owed stops settle
  only on a positive 404 **under the same `engineId`**: a human re-enrollment updates
  `cluster_uid` and keeps `engine_id`, so they can. With `engineId` = the cluster UID they could
  never settle. This is Docker's N1 reasoning.
- **Automatic first enrollment:** when no row and no `device-kubernetes` device exist, the first
  fully successful attest writes the row. It does so under a `LockService` deployment lock taken
  outside the transaction, in one `@Transactional()` with the platform audit event
  `device_kubernetes.enrolled` (actor `system`), re-checking "no row and no device" under the
  lock. The device count runs `asPlatform` with its `// org-filter: deployment-wide …` marker.
- **Human re-enrollment:** `capybara device-kubernetes enroll`, run in a kernel pod (`kubectl
  exec`), because it needs the in-cluster token. It shows the measured facts and the impact, asks
  for confirmation, and updates only `cluster_uid`, `namespace` and `generation` (raised), with
  the audit event `device_kubernetes.reenrolled`. Nothing else changes: no allocation, stop or
  device row.
  - **Deliberate difference from the Docker code.** `capybara device-engine enroll` refuses while
    any Docker device exists. Here re-enrollment is allowed with devices present. Otherwise a lost
    cluster would deadlock: no stop could settle, and no device could be removed. The old pods
    then read 404 under the kept `engine_id`, so owed stops settle and the devices take the
    `SandboxGoneError` path to their next generation. The confirmation screen lists the device
    count. There is no HTTP route, so `check:platform-ops` has nothing to exclude.
  `capybara doctor isolation` prints the state.
- **Restore:** a PG restore into the same cluster keeps working, because the UID is unchanged and
  it holds no secret. A PG restore into another cluster fails every Kubernetes device closed
  (`device.unavailable`) until a human re-enrolls. There is no backup exclusion to document; the
  runbook line says this.

## 8. Stops, cleanup credential, outcomes

### 8.1 `StopTarget` and `verifyStop`

- `StopTarget.transport.kind` gains `"kubernetes"`, with the same fields as `docker | e2b`:
  - `allocationId`;
  - `deploymentId`;
  - `engineId` (the enrollment's);
  - `resourceId` (the pod UID);
  - `cleanupCredentialRef` (§8.2).

  `CloudStopIdentity` covers it. `DockerStopIdentity`'s `role` and `fence` have a Kubernetes
  twin, `KubernetesStopIdentity`.
- **Stop transport for `kill` obligations** (Docker's `stopAttempt`: a 10 s deadline, the target
  checked field by field against the route, attest and `target.check()` around every request):
  attest, then read the pod by name.
  - With the bound UID and Running: the agent's root `kill` with `{tags: [tag]}` over §5.1.
    `stopped` must contain the tag (the root tombstone), then `verifyStop`.
  - With the pod 404 or another UID: evidence at once (§6.3).
  - With the bound UID and a `deletionTimestamp`: no evidence yet; the stop stays owed.
- **Stop transport for `shutdown`:** the graceful delete of §6.3. Evidence on the 404 / other UID.
- **`verifyStop(target)`:** attest, then `GET` the pod by its deterministic name.
  - It holds for any obligation when the answer is 404 or `metadata.uid ≠
    target.transport.resourceId`.
  - For a `kill` obligation it also holds on a Running pod with the bound UID whose root
    `status <tag>` answer, read after the `kill`, is terminal.
  - A pod with the target's UID and a `deletionTimestamp` does **not** hold (still terminating).
  - Any other answer, an attest refusal or a parse doubt does not hold, and the stop stays owed.

  It never lists by label. Docker's `verifyStop` is still only a test callback, so DK1 writes the
  first production one.
- **`authorizeRetirement`:** as Docker's, with `kind: "kubernetes"`, matching `deploymentId`,
  `engineId` and `cleanupCredentialRef` with the route's.

### 8.2 The cleanup credential model

Stops must not depend on the revision, its registration or work credentials (`StopTransport`).
Today:
- **E2B** allocations pin a platform credential version: `cleanup_credential_ref` (uuid, FK to
  `device_cleanup_credentials`, migration 0293), held for cleanup even after the key rotates.
- **Docker** allocations are **keyless** (`credential_origin = 'keyless'`, ref NULL): the
  route's own authentication (the guard caller secret) is deployment-level, so there is nothing
  to pin.

**Kubernetes is keyless, like Docker.** The only credential is the kernel's own ServiceAccount
token, read from its projected file. It is deployment-level, held by every kernel replica, never
given to a revision or a sandbox, independent of the plugin's install state, and rotated by the
kubelet. A per-allocation pin would add nothing that the enrollment's `engine_id` and the
attest's cluster UID do not already bind.
- **Migration.** A new migration widens 0293's `keyless` check from `provider = 'device-docker'`
  to `IN ('device-docker', 'device-kubernetes')`. 0293 itself stays as applied.
- **The stop seam.** `ProviderEmergencyStop.allocation` refuses a keyless route today ("Keyless
  Docker is not enabled on this seam"). DK1 adds the keyless path for `kind: "kubernetes"`, with
  the route bound by `deploymentId` + `engineId` + the attest. The `StopTarget`'s
  `cleanupCredentialRef` is `""` for keyless, and the comparison is `route.keyless &&
  target.cleanupCredentialRef === ""`. Docker can take the same path when its production stop
  lands.
- **The token's ServiceAccount.** If it ever changes (a reinstall under another name), the
  attest's RBAC reads fail and every stop stays owed; nothing is silently reused.
- **Revocation.** A revoked or uninstalled revision never blocks cleanup. The worker runs stops
  and sweeps with the kernel token on the kernel's direct path (`DeviceProviders`), never through
  the child.

### 8.3 Outcomes (Docker §4, mapped)

| Condition | Result |
| --- | --- |
| An attest fact missing or wrong (cluster UID, runtime handler, VAP, probe stale, namespace level) | Refused before any send; `device.unavailable` |
| API server unreachable, TLS or CA failure before the request was written | `DeviceRequestNotSentError` |
| `403` (RBAC), `422` / `400` from admission (VAP or PSA) on a create | Refusal. The admission message is logged with names only, and the tool sees an actionable `device.unavailable` naming admission |
| `403 exceeded quota` | A capacity error naming the quota |
| `409` precondition failure, `AlreadyExists` for a name the call did not create | `StaleFenceError` (§6.4), or a refusal |
| Exec upgrade refused, or the WebSocket lost before the frame was fully written | `DeviceRequestNotSentError` only when the API server answered the upgrade with an error status; otherwise unknown |
| WebSocket lost after the frame was written; no `result`; status channel missing | `SandboxOperationOutcomeUnknownError`; tags stay owed |
| Grant revoked, epoch past 5 s, abort | `call.check()` fails, and the stream closes; owed kills go through the outbox |
| Pod with the bound UID missing at a work call | `SandboxGoneError` (resume answers `"gone"`) |
| PVC missing at `create` | `FileSystemGoneError` |

Logs and errors never carry the token, the cluster UID, another org's names or labels, or argv
beyond the subcommand.

## 9. The orphan sweep

**The interrupted-create sweep** (`sandbox-suspend-idle`, every minute, PG ledger only) works
unchanged:
- it finds `creating` rows with no handle older than 2 min;
- it calls `destroyByName`;
- `destroyByName` deletes the deterministic device pod, egress pod and policy (§6.2), and the
  allocation moves to retired.

Docker has no inventory sweep today. Kubernetes gets one, modelled on `E2bInventory`, as
`DeviceKubernetesInventory`, a `@LockedCron("*/10 * * * *", {name: "device-kubernetes-inventory"})`
in `WorkerModule`:
- **What it lists:** pods, PVCs and NetworkPolicies in `capybara-devices` with
  `capybara.dev/deployment=<deployment.id>`, through the label selector, in pages of 500. Only
  objects of this deployment; another deployment sharing the namespace is never touched.
- **What it deletes:** only on positive evidence that matches the E2B rule: the object's
  `capybara.dev/allocation` names an allocation that is dead in PG, by E2B's definition: retired,
  or reserved in phase `no_effect` / `abandoned_unresolved`. It must be seen dead in two runs at
  least 10 min apart, by PG time. It deletes at most 20 per org per run, with the UID precondition, gracefully. An
  object whose labels name no known allocation, or that carries a malformed label, is only
  counted (metric `capybara.device.kubernetes.unknown_objects`). The sweep never deletes on
  missing data.
- **Order:** pods first, then NetworkPolicies, then PVCs, and a PVC only after its file system
  allocation is dead **and** no pod of the device exists.
- **Live allocations are kept**, whatever the object's age.

## 10. Config

All fields `platformOnly`, not hot; K2 adds them to `config/schema.ts` (`adding-config`,
`docs/config.md` regenerated). DK1 does not edit the schema.

```yaml
devices:
  kubernetes:
    namespace: capybara-devices
    runtimeClass: capybara-gvisor        # ACK: runv
    storageClass: alicloud-disk-essd     # block storage; root squash refuses (§5.3)
    storageMinimumMb: 0                  # the class's minimum claim (ACK ESSD: 20480); diskMb rounds up
    egressDeniedCidrs: []                # on top of the closed classes; add non-private pod / Service CIDRs
    imagePullSecret: ""                  # the name of a Secret in the namespace (ACR); never its bytes
    launchWaitMs: 120000                 # Running + Ready + layout, first pull included
    maxConcurrentExecs: 64               # per replica; over it refuses, never queues
    serviceAccount: capybara-device      # the device pods' SA (no bindings)
```

The **plugin's** deployment config (DK2) mirrors device-docker's narrowed one: `deniedCidrs`,
`refuseOpenNetwork` and `sandboxImage` (digest form only, for offline mirrors such as ACR). There
is no `runtime`, `network`, `volumeDriver` or `endpoint` field. The host reads the fields, the
child never sees them, and cluster fields live only in the kernel config above. The plugin
archive's `images.json` pins the sandbox image, the egress image and `agentDigest`, so the
reviewed grant covers them. The VAP parameter ConfigMap (operator-owned) must carry the same
digests, or the attest refuses (§4.1).

## 11. Tasks this addendum implies

| Task | Repo | Content |
| --- | --- | --- |
| DK1 | core | `provider-transports/kubernetes.ts` (§2, §5, §6), `contracts.ts` (`kind: "kubernetes"`); every `transport.kind` site, including `provider-emergency-stop.ts`'s provider-to-kind ternary, which becomes an explicit map; the stop and retirement transports with the first production `verifyStop` (§8), the keyless seam and the 0293 widening migration (§8.2), the enrollment table, CLI and audit (§7), `DeviceKubernetesInventory` (§9), the dispatch entry in `providers.ts` and the isolated host's engine rows, the device steps of the K3 probe job (§4.2), fixtures shared with H2 (§3) |
| DK2 | plugins | `@capybara-hq/plugin-device-kubernetes` (declarations §2.5, config §10, `images.json`); the image contract additions `layout` (§5.3), `RLIMIT_NPROC` (§5.4), `version`'s `seccomp` report (§5.5), with violating-image tests; the egress image unchanged |
| H2 | core | The device VAP and its parameter ConfigMap, PSA labels (`enforce=baseline`, `warn` / `audit=restricted`), the probe RuntimeClass `capybara-probe-runc`, default deny, `capybara-device` SA and PriorityClass, the Role of spec §7.6 plus the read-only ClusterRole of §4.1 |
| K2 | core | The `devices.kubernetes` fields of §10 in `config/schema.ts` |
| (scope item) | both | Services, `openStream`, `privateHosts` (per-grant policy holes) and the in-place network update on Kubernetes. Not committed: the coordinator raises it at the phase 2 milestone. Not in DK1 or DK2. |

Tests (DK1 and H2):
- golden step bodies for every row of §6.2;
- the VAP fixtures of §3 and §4.2, each a named fixture. Among them, a device pod conforming in
  every other way must be **refused** when its `runtimeClassName` is `runc`, is outside the
  configured gVisor / `runv` set, or is missing. Baseline plus the VAP must refuse an extra
  capability, privilege escalation and hostPath, and must admit DK1's builder output.

Further DK1 tests: `verifyStop` holding on
404 and on another UID, but not on a terminating pod with the target UID; no force delete
anywhere (a unit check on every DELETE body); republication under the lease with the UID
precondition, and no route during the gap; exec frames refused past the limits and on a wrong
subprotocol; sweep decisions (a dead allocation seen twice deleted, a live one kept, unknown
counted); enrollment races (one row, one audit event). Container tests run against the fake API
server (C1's `startFakeKubernetes`, extended with exec, PVCs and NetworkPolicies). Live tests on
k3s run only with `CAPYBARA_TEST_K8S_KUBECONFIG`.

## AGENTS.md rules touched

- **Sandboxes:**
  - Providers are bound for life, and only verified brokers isolate: here the kernel-built
    `kubernetesTransport` on `runsc` or a VM runtime, never `runc`.
  - Per-call `OperationRules` cover write roots and network, through the egress pod.
  - Private hosts stay closed (`privateHosts: false`), and sandbox loopback is open inside the
    pod.
  - Every command and outside write is reviewed, and every check fails closed.
  - Kill on abort is the in-sandbox supervisor's. Stops count only on graceful-delete evidence.
  - There is no socket proxy; the API server is reached only with the kernel's token.
- **Device access:** dependent stops are owed transactionally through the existing ledger, and
  cleanup uses only the kernel's own credential.
- **Extensions:** `device-kubernetes` runs isolated only, a failed isolation refuses activation,
  and declarations come from the enforcing transport.
- **Multi-replica discipline:** no attest or cluster fact is cached in process across calls, and
  the sweep and probes are `@LockedInterval` jobs in `WorkerModule`. Enrollment is
  `@Transactional()` with its lock outside the transaction.
- **Migrations:** one platform table without `org_id` and without an extension login grant, and
  a new migration that widens 0293's keyless check (0293 itself is immutable).
- **Config:** the `devices.kubernetes.*` fields are `platformOnly` and not hot; K2 adds them.
- **Plugins and the catalog:** the images and `agentDigest` are pinned inside the reviewed
  archive, and the operator's VAP parameters must equal them.
- **Tests:** new unit and container tests join their lists, and none uses a fixed sleep.
- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
