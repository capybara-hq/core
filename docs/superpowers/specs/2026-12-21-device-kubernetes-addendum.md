# Device protocol addendum: conversation sandboxes on Kubernetes (`device-kubernetes`)

For the Kubernetes isolation line (task DK1a), 2026-12-21. This is the device line's addendum to
[Isolation backends](2026-12-21-kubernetes-isolation-backend-design.md) §7 (revision 4). It covers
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
DK1 (core) and DK2 (plugins) implement it. ACK examples are deferred and grant no v1 runtime.

The Docker design's rules hold unless this document says otherwise: the image contract v2 (§2.4),
names derived from the bound device, closed request templates with validated answers, attest
before every send, the device ledger, owed stops as outbox rows, and fail closed.

## 1. What changes, and why

| Docker relies on | Kubernetes has instead | So |
| --- | --- | --- |
| The `device-engine-guard`, the only path to the socket: it measures the Engine, attests, mirrors the ACL and is the authority for the create body (§2.2) | The API server, reached over TLS pinned to the cluster CA with the kernel ServiceAccount's own token. RBAC limits verbs to `capybara-devices` (spec §7.6). PSA plus the device ValidatingAdmissionPolicy (VAP) enforce the pod shape **before** anything runs (§3). | No guard process. The VAP and RBAC replace the guard's create rules and allowlist; the transport's own `attest` (§4) replaces the guard's measurement. The transport still builds every body and checks every answer itself, so a cluster whose VAP is missing still fails closed (§4.2). |
| The HMAC caller secret and the single-use nonce (S3) | The kernel's projected ServiceAccount token, re-read on rotation (C1); no other caller holds it | No caller secret for this transport. Sandboxes never get a token (`automountServiceAccountToken: false`, VAP). |
| Engine identity `engineTag` from `/info`, K and the peer probe (§2.3) | The `kube-system` namespace UID, read on every attest (§4.1). There is no isolation peer to compare: extension lanes and devices are separate namespaces under separate VAPs on one API server, not two daemons. | No K, no peer probe, no backup exclusion. Paired / device-only modes collapse to one mode (§4.3). |
| `inspect` of the created container **before** `start` | A pod starts as soon as it is scheduled; there is no "created, not started" state | The VAP admits only the fixed shape. The kernel re-reads the pod, checks the shape and the image digest the kubelet reports, and runs `settle`, `harden` and `version` **before** any work, file or network rule reaches it (§5.2). A pod that fails is deleted. Until then it holds no data and has no route out. |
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
| Instance and proxy NetworkPolicies | `cap-device-<deviceId>` and `cap-device-<deviceId>-egress` | with the device pod |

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

- `runtimeClassName` = `devices.kubernetes.runtimeClass`. Its handler must be `runsc` (§4.1).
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

- `capybara-devices` has `default-deny` (`policyTypes: [Ingress, Egress]`, `podSelector: {}`), installed by
  the chart (H2).
- Create two policies with the pods and delete both with them. Each policy has one selector.
  Check the device id, role and exact rules independently. A partial create cannot admit a
  device. Reconcile both objects by allocation, fence and UID on retry, cleanup and sweep.
  - `cap-device-<deviceId>` selects the device pod (`capybara.dev/device=<id>`, `role=instance`): egress only to pods
    with `capybara.dev/device=<id>`, `role=egress`, on TCP `PORT` and `SOCKS_PORT`;
  - `cap-device-<deviceId>-egress` selects the same device’s egress pod: ingress only from that device pod on those ports. Egress goes to the
    cluster DNS pods (namespace `kube-system`, `k8s-app=kube-dns`) on UDP and TCP 53, and to an
    `ipBlock` `0.0.0.0/0` (and `::/0` where the cluster has IPv6) with `except` = the closed
    classes (loopback, RFC 1918, CGNAT `100.64.0.0/10`, link-local, `169.254.169.254` and
    Alibaba's `100.100.100.200`, multicast, reserved) plus `devices.kubernetes.egressDeniedCidrs` and
    `devices.kubernetes.apiServerPublicCidrs`.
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
| `Runtime` `runsc` (paired) | `runtimeClassName` is present and is in the configured set from the parameter (only the configured gVisor class). Missing, `runc` or any other class is denied. The RuntimeClass's handler is checked by the transport's attest (§4.1), because CEL cannot read another object. |
| `CapDrop ALL`, `CapAdd` exactly the four agent caps | Device and `layout`: `drop == ["ALL"]`, `add` is exactly `{CHOWN, KILL, SETGID, SETUID}`. Egress: no `add`. |
| `ReadonlyRootfs`, `no-new-privileges`, `Privileged: false` | `readOnlyRootFilesystem: true`, `allowPrivilegeEscalation: false`, `privileged` unset or false, on every container |
| `User: "0"` only for the agent | `runAsUser: 0` only on the device and `layout` containers; the egress container runs as 1000 and non-root |
| Mounts only `cap-device-<id>-…` volumes | Exactly the volumes of §2.2. The only PVC is `cap-device-<id>` with the pod's own device id, mounted by the sub-paths and modes of §2.2 (`/skills` read-only). Egress pods have no volumes. |
| tmpfs options | `emptyDir` with `medium: Memory` and a `sizeLimit`, under the listed names only |
| No ports, no host namespaces | No `hostPort`, `hostNetwork`, `hostPID` or `hostIPC`; `shareProcessNamespace` false; no `hostAliases` |
| Labels | The `capybara.dev/*` labels of §2.1 are present, and the name's device id equals the label |
| (no counterpart) | `automountServiceAccountToken: false`, the `capybara-device` SA, `enableServiceLinks: false`, `dnsPolicy: None` on device pods, `requests == limits` |
| Network create rules | The VAP also binds `NetworkPolicy` objects: the base name selects only the matching instance and the `-egress` name only its proxy. Each must select the exact device and role and may only add the shape of §2.4 (no namespace selector except `kube-system` DNS, the fixed `ipBlock` `except` superset) |
| PVC create rules | PVC: the configured StorageClass, `ReadWriteOnce`, no `dataSource` / `dataSourceRef` (no cloning another device's disk), the labels |
| Registry auth only on pulls (`X-Registry-Auth`) | `imagePullSecrets` is absent, or exactly `[{name: <devices.kubernetes.imagePullSecret>}]` from the parameter |
| Every create body, and no later change | `matchConstraints` covers `CREATE` **and** `UPDATE` of `pods`, `pods/ephemeralcontainers`, `persistentvolumeclaims` and `networkpolicies` in `capybara-devices`. An `UPDATE` may not change any field the rules above pin, and adding an ephemeral container is always denied. |

**One canonical policy.** The policy and its binding are defined once, in the kernel
(`sandbox/kubernetes/device-shape-policy.ts`: `failurePolicy: Fail`; the binding has
`validationActions: [Deny]`, a `paramRef` to the ConfigMap in `capybara-devices` with
`parameterNotFoundAction: Deny`, and `matchResources.namespaceSelector` matching exactly
`kubernetes.io/metadata.name=capybara-devices`). H2's chart template is generated from that file,
and `check:helm-chart` fails when the rendered objects differ from it. The attest compares the
live objects with the same source (§4.1).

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
/** The stop and retirement route: Docker's stopLaunches narrowing. It has no create template,
 * and `bind` and `secret` refuse. Only reads, the agent's root `kill` / `status` and graceful
 * deletes of the target's own deterministic names pass. */
interface KubernetesStopRoute extends Omit<KubernetesRoute, "bind" | "secret"> {
  verifyStop(target: StopTarget, signal: AbortSignal): Promise<boolean>;
  authorizeRetirement(target: StopTarget, signal: AbortSignal): Promise<boolean>;
}
interface KubernetesProof extends InspectionOrigin {
  readonly runtimeHandler: "runsc";
  readonly policyInForce: true;
}
```

**The attest's facts** (read live before the first send of a call, and again after its last
send, as Docker does; any missing or malformed fact refuses with `device.unavailable` before a
send):

| Fact | How | Replaces |
| --- | --- | --- |
| Cluster identity | `GET /api/v1/namespaces/kube-system` → `metadata.uid` equals the `cluster_uid` of the **engine row the call names** (§7): the current engine for work, and the target's `engineId` for a stop. A retired engine row never attests. | `engineTag` from `/info` |
| Namespace | `devices.kubernetes.namespace` equals that engine row's `namespace`. A config change at restart therefore refuses until a human re-enrolls (§7). | — |
| Namespace claim | `GET` the namespace: its annotation `capybara.dev/deployment` equals `deployment.id`. The chart sets it, and no two deployments may share the namespace (§9). | — |
| `deploymentId` | `deployment.id` equals the engine row's | same |
| Runtime | `GET RuntimeClass <runtimeClass>` → `handler` equals `runsc`; `runc` or anything else refuses. The created pod's `runtimeClassName` must equal the configured one (§5.2). | `Runtimes.runsc` + `--oci-seccomp` |
| Admission in force | `GET` the ValidatingAdmissionPolicy `capybara-device-shape` and its binding. Their `spec`s deep-equal the canonical source (§3), after removing only the server-defaulted fields on an allowlist. That pins `failurePolicy: Fail` (with `Ignore`, a CEL error admits), `validationActions: [Deny]`, the `paramRef` and `parameterNotFoundAction: Deny`, and a `matchResources` that covers `capybara-devices` and the `UPDATE` / ephemeral-container rules. The parameter ConfigMap's digests and pull-secret name equal the revision's pins and the config. | the guard's create rules |
| Probe fresh | The last device dry-run and network probe result in PG (§4.2) is `ok` and at most 20 min old (two probe periods) | the guard being on the only path |
| Namespace | `capybara-devices` carries `pod-security.kubernetes.io/enforce=baseline` (or stricter), with `warn` and `audit` set to `restricted` (§2.2) | — |
| Images | No pre-pull, so no `imagesReady`. The kubelet pulls by digest. The created pod's `status.containerStatuses[].imageID` must name the pinned digest before any work (§5.2) | pinned images present |

The cluster-scoped reads need a read-only `ClusterRole`, restricted by `resourceNames`:
`namespaces` `get` [`kube-system`, the device namespace], `runtimeclasses` `get` [the configured one],
`validatingadmissionpolicies` and `validatingadmissionpolicybindings` `get`
[`capybara-device-shape`]. The parameter ConfigMap is `get` in `capybara-devices` by name. This
is an addition to spec §7.6, handed to H2.

The attest costs five GETs and one PG read, twice per call. That is in line with Docker's two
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
  | `runtime-foreign` | `runtimeClassName` is `capybara-probe-foreign`, an existing class with handler `runsc` outside the configured set | VAP |
  | `runtime-missing` | no `runtimeClassName` | VAP |
  | `cap-extra` | `add` gains `SYS_ADMIN` (outside baseline) | PSA and VAP |
  | `cap-baseline-extra` | `add` gains `NET_BIND_SERVICE` (allowed by [Baseline](https://kubernetes.io/docs/concepts/security/pod-security-standards/#baseline), outside the four) | VAP |
  | `privilege-escalation` | `allowPrivilegeEscalation: true` | VAP |
  | `privileged` | `privileged: true` | PSA and VAP |
  | `host-path` | an added `hostPath` volume | PSA and VAP |
  | `host-namespace` | `hostPID: true` (and `hostNetwork`, `hostIPC` as separate fixtures) | PSA and VAP |
  | `root-egress` | the egress pod with `runAsUser: 0` | VAP |
  | `image-foreign` | a device container image outside the pinned digest | VAP |
  | `token-mount` | `automountServiceAccountToken: true` | VAP |
  | `pvc-other-device` | the device pod mounts another device's PVC | VAP |
  | `policy-other-device` | a NetworkPolicy `cap-device-<id>` selecting another device's pods | VAP |

  A refusal counts only when it names its refuser. A VAP refusal is `422 Invalid`, and its
  message names `ValidatingAdmissionPolicy 'capybara-device-shape'` and the binding. A PSA refusal
  is `403 Forbidden`, and its message names `violates PodSecurity "baseline`. A "PSA and VAP" row
  accepts either refuser. Any other refusal fails the probe and is recorded by name: a missing
  PriorityClass, an unknown RuntimeClass, quota, another webhook, RBAC. An admission is a failure
  too. Each VAP row is also proven against the VAP alone, offline, by H2's CEL fixtures, so a
  PSA refusal cannot hide a VAP gap.

  Repeat the wrong-device case for both policies and reject swapped roles and rules.

  **Positive controls** (each must be **admitted** in dry-run, or the probe fails): DK1's
  builder output for a probe device's device pod, egress pod, PVC and both NetworkPolicies. This proves
  the refusals come from the rules, not from a namespace that refuses everything (a missing
  PriorityClass, SA or quota);
- **network:** a probe device and its egress pod (the same builders, a probe device id). From the
  device, anything but its proxy must fail: another proxy, the kernel's pods, the API server's
  Service IP, cluster DNS, the metadata addresses and a public address directly. Through its
  proxy, a private destination, a metadata destination and **every address in
  `devices.kubernetes.apiServerPublicCidrs`** (ACK's public API endpoint) must be refused, and a
  public one admitted when the probe runs in `open-public`;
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

- **The exec reaches only the bound pod.** The exec URL names the pod by name, and the API server
  has no UID precondition on exec. Docker only ever execs a container it has just inspected
  (`routes.ts`). Here three checks close that gap:
  - immediately before the upgrade, `GET` the pod: `metadata.uid` equals the bound `resourceId`,
    `deletionTimestamp` is unset and the phase is `Running`;
  - every frame except the create's first `settle` carries `incarnation` (the one pinned from
    that `settle`, as service frames already do). The agent refuses a mismatch before acting.
    This is a contract addition (plugins DK2);
  - immediately after the stream ends, `GET` the pod again: the same UID, still not deleting.

  If any check fails, the result is discarded. The outcome is `SandboxOperationOutcomeUnknownError`
  (never "ran", never "not sent") and the tags stay owed. A replacement can only be a pod of the
  same device and generation that the kernel built: it runs the reviewed agent, which refuses on
  the incarnation, and its sandbox users cannot read the root dispatcher's stdin (non-dumpable).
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
2. `bind(allocationId, pod.uid)` commits the pod UID as `resourceId`, with a lowercase UUID
   check. As on Docker, the bind follows the create directly (Docker checks a 64-hex ID in
   `DockerAllocations`), so a pod the kernel created is always owned before anything waits on
   it. The file system binds `(fs allocationId, "cap-device-<id>")` after its PVC is read, as
   Docker binds its volume name.
3. The pod is watched to `Running` within the launch wait (`devices.kubernetes.launchWaitMs`,
   default 120 s, which covers a first pull). `Unschedulable` past the wait is deleted and maps to
   a capacity error. `ErrImagePull` deletes the pod and refuses with the image named.
4. `status.containerStatuses[device].imageID` and the `layout` init container's `imageID` end in
   the pinned digest. `layout` exited 0.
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
  - no preallocated service-slot directories. The rc.47 base image creates accounts
    `capybara-svc-0` through `capybara-svc-15` with matching UIDs and GIDs 1110 through
    1125. Verify those identities in the image. The supervisor creates and verifies
    `service-<hash>` directories on demand. This does not enable services on Kubernetes.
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
  (ACK custom kubelet parameters). K4 run the fork bomb.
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
- **`suspend`** (exclusive lease) deletes the device pod, the egress pod and both
  NetworkPolicies, gracefully with UID preconditions (§6.3). It answers once the device pod reads
  404 or carries a different UID. The PVC stays.
- **`resume`** never creates a pod. It reads the device pod by name. A 404 or a different UID
  answers `"gone"`, and `SandboxService`'s existing recovery (a suspended instance resumed to
  `gone`) creates the next generation on the kept file system: a new allocation, a new
  allocation reservation, `bind` of the new pod UID, `restarted: true`. A pod with the bound UID still present
  (a suspend that lost its reply) is deleted first, then `"gone"`.
- **What is lost:** every process. The tags that were live are covered by the pod-gone evidence
  (§6.3). Their records stay on the PVC, and the new incarnation's `settle` (`live: []`) and the
  watermark rules apply as after an E2B resume (Docker §2.4: "on E2B after a resume everything is
  already gone"). Owed kills against the old generation settle on that evidence, never by resuming
  for a kill.
- **Cost:** a resume is a pod start including scheduling. K4
  measure it. `suspendIdle` keeps its timing.

### 6.2 Method map

| `DockerWork` method | Docker | Kubernetes |
| --- | --- | --- |
| `createFileSystem` | three volumes, labelled, `DriverOpts.size` only with a driver | PVC `cap-device-<id>` on `storageClass`, request = `diskMb` rounded up to the class minimum, labels. It waits for `Bound` only when the class binds `Immediate`; with `WaitForFirstConsumer`, binding happens at the first `create`. The disk limit is always enforced (the PVC size). |
| `destroyFileSystem` | delete three volumes | `DELETE` the PVC, with the UID precondition from the read that checked its labels; 404 is done. It refuses while any device pod mounts it (the kernel only destroys after the instance). |
| `destroyFileSystemByName` | by name, labels checked | the same, by the deterministic name, labels checked first |
| `create` | internal network, egress container, instance container, inspect, start, agent `settle`, `harden`, `version` | Read the PVC: missing → `FileSystemGoneError`, never an empty one. Then the egress pod (§2.3) under `identity.fence` and both NetworkPolicies, then the device pod (§2.2), then §5.2. A `create` that finds its own name already present adopts it only when the labels carry this allocation and fence (the lost-reply adopt); otherwise it refuses. |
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
| `destroy` | egress container (by ID), instance container, network, by name | device pod, egress pod, both NetworkPolicies, each by name with the UID precondition from the read that checked its labels and fence; graceful (§6.3); 404 is done |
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

An engine here is **one (cluster, namespace) pair**. Every allocation carries the `engine_id`
it was created under (as on Docker), and every stop is verified only against that engine's
cluster and namespace. A 404 from another cluster or namespace is never evidence.

- **Table** `device_kubernetes_engines`: a platform table with no `org_id` and no extension
  login grant. It holds one row per engine, and a partial unique index allows only one
  current row (`retired_at IS NULL`). Columns:
  - `engine_id` (uuid, minted per enrollment, never reused);
  - `deployment_id`;
  - `cluster_uid` (the measured `kube-system` UID);
  - `namespace`;
  - `enrolled_by` (`system` | `operator`) and `enrolled_at`;
  - `retired_at` and `retired_reason` (`reenrolled` | `cluster_lost`).
- **`engineId` is minted, not the cluster UID** (a refinement of spec §7.5's wording). The engine
  row binds the UID and the namespace, and the attest compares both live (§4.1). So the
  allocation's `engineId` is the per-allocation record of where its objects live.
- **Automatic first enrollment:** when no current row and no `device-kubernetes` device exist,
  the first fully successful attest writes the row. It also checks the namespace claim
  annotation (§9). It does so under a `LockService` deployment lock taken outside the
  transaction, in one `@Transactional()` with the platform audit event
  `device_kubernetes.enrolled` (actor `system`). Under the lock it re-checks "no row and no
  device"; the device count runs `asPlatform` with its `// org-filter: deployment-wide …` marker.
- **Human re-enrollment:** `capybara device-kubernetes enroll`, run in a kernel pod (`kubectl
  exec`), because it needs the in-cluster token. It shows the measured facts and the impact, asks
  for confirmation, retires the current row (`reenrolled`) and mints a new engine.

  Docker's `capybara device-engine enroll` refuses while any Docker device exists, deleted ones
  included (`pairings.ts`, `writeEnrollment`). Here the refusal is at least as broad. Re-enrollment
  is **refused while any of these exists**:
  - a `device-kubernetes` device in any org, deleted ones included;
  - a non-retired allocation of the current engine;
  - a cleanup recovery, lookup or resource row of that engine;
  - an orphan record of that engine;
  - an unresolved `device_create_intents` row of that engine. Kubernetes writes none: like Docker
    (`DockerAllocations`), it has only the allocation ledger and the interrupted-create sweep,
    and today only `e2b-create.ts` writes intents. The check is kept so that no future writer
    can strand one.

  The counts run `asPlatform` with their `// org-filter: deployment-wide …` markers, under the
  enrollment lock, inside the transaction. A namespace move or a config change therefore goes
  through deleting the devices and letting erasure finish, or through the path below. There is no HTTP route, so `check:platform-ops` has nothing to exclude.
  `capybara doctor isolation` prints the state.
- **Cluster lost** (`capybara device-kubernetes enroll --cluster-lost`): the only way past live
  allocations. The operator attests, by typing the old engine's cluster UID and namespace back,
  that the old cluster or namespace is gone or will be torn down outside Capybara. In one
  transaction, under the enrollment lock and holding the engine row `FOR UPDATE`, every
  non-retired allocation of the old engine (reserved, bound or retiring, `creating` rows
  included) takes the **`key_revoked` precedent** (`cloud-credential-retire.ts`,
  `retireAllocation`), step for step:
  - the allocation becomes `retired`;
  - its unsettled `device_provider_stop_evidence` rows get `retired_at`, never `settled_at`.
    That column pair is the only stop state there is (0279), so "orphaned, never verified" is
    exactly `retired_at` without `settled_at`, as for a revoked key;
  - the device gets `engine_unauthorized_at`;
  - `recordOrphan(db, "cluster_lost", …)` writes the orphan with the new reason, plus a resource
    orphan for a bound `engine_resource_id`, as `key_revoked` does.

  Then:
  - mark the locked old engine retired with `cluster_lost` before changing pending intents.
    The marker and all other retirement effects commit or roll back together.
  - only unresolved pending requests of that engine without a resource id (none are written
    today) move to `abandoned_unresolved`. Preserve known resource identities as evidence.
  - cleanup recovery and lookup rows of the engine become orphans with the same reason;
  - the devices' file systems become `lost` (`device.files_lost`: the PVCs are in the old
    cluster).

  Erasure treats these as **non-blocking**: `e2b-cloud-erasure.ts`'s `clear` check counts only
  evidence with both `settled_at` and `retired_at` NULL. An org erasure therefore completes, and
  the orphans stay for the operator.
  - the audit event `device_kubernetes.cluster_lost` (actor the operator) carries the counts and
    both engine ids;
  - a new engine is minted.

  The next use of each device creates a new generation on the new engine and reports the lost
  files, as for any file system gone at the provider.
- **No reservation under a retired engine.** `reserveDeviceAllocation` (for this provider) reads
  the current engine row `FOR SHARE` in the reservation's own transaction and writes that row's
  `engine_id`. Re-enrollment and cluster-lost hold it `FOR UPDATE`, so the two serialize. A
  replica that read the engine before a cluster-lost commit finds it retired under the share
  lock, and refuses with `device.unavailable` before any create is sent.
- **Restore:**
  - A PG restore into the same cluster and namespace keeps working: the UID is unchanged and the
    rows hold no secret.
  - A restore into another cluster, or a blue/green move, fails every Kubernetes device closed
    (`device.unavailable`: the current engine's cluster UID does not match) until the operator
    re-enrolls by one of the two paths above.

## 8. Stops, cleanup credential, outcomes

### 8.1 `StopTarget` and `verifyStop`

- `StopTarget.transport.kind` gains `"kubernetes"`, with the same fields as `docker | e2b`:
  - `allocationId`;
  - `deploymentId`;
  - `engineId` (the engine row the allocation was created under, §7);
  - `resourceId` (the pod UID);
  - `cleanupCredentialRef` (§8.2).

  `CloudStopIdentity` covers it. `DockerStopIdentity`'s `role` and `fence` have a Kubernetes
  twin, `KubernetesStopIdentity`.
- **The stop route** is `KubernetesStopRoute` (§4.1): Docker's `stopLaunches` narrowing. It has
  no create template; `bind` and `secret` refuse. It addresses only the target's own
  deterministic names in the engine row's namespace.
- **Stop transport for `kill` obligations** (Docker's `stopAttempt`: a 10 s deadline, the target
  checked field by field against the route, attest and `target.check()` around every request):
  attest against the **target's** engine row (cluster UID and namespace equal to the live
  values; a retired engine refuses), then read the pod by name.
  - With the bound UID and Running: the agent's root `kill` with `{tags: [tag]}` over §5.1.
    `stopped` must contain the tag (the root tombstone), then `verifyStop`.
  - With the pod 404 or another UID: evidence at once (§6.3).
  - With the bound UID and a `deletionTimestamp`: no evidence yet; the stop stays owed.
- **Stop transport for `shutdown`:** the graceful delete of §6.3. Evidence on the 404 / other UID.
- **`verifyStop(target)`:** attest against the target's engine row, as above, then `GET` the pod
  by its deterministic name **in that row's namespace**. A target whose engine is retired, or
  whose engine's cluster UID or namespace differs from the live ones, never holds: its stops stay
  owed, or end only through the cluster-lost path (§7).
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
- **Migrations.** One new expand-only migration widens every provider and role check that
  keyless Kubernetes allocations meet (§11 lists each one). Applied migrations stay as they are.
- **The stop seam.** `ProviderEmergencyStop.allocation` refuses a keyless route today ("Keyless
  Docker is not enabled on this seam"). DK1 adds the keyless path for `kind: "kubernetes"`, with
  the route bound by `deploymentId`, `engineId` and the attest. Docker can take the same path
  when its production stop lands.
- **NULL ↔ `""`, in one place.** The database stores keyless as `credential_origin = 'keyless'`
  with `cleanup_credential_ref` NULL; it is a uuid column and never holds `""`. Only one function
  maps between them: `cloudStopCredentialRef(row)` in `provider-emergency-stop.ts`, which maps
  keyless + NULL to `""` and refuses keyless with a non-NULL ref and non-keyless with NULL.
  - The route builds its `cleanupCredentialRef` with the same function.
  - The deep comparison in `ProviderEmergencyStop.allocation` (today `cleanupCredentialRef:
    a.cleanup_credential_ref`) compares the mapped value.
  - `target()` copies the mapped value into the `StopTarget`.
  - Nothing else reads the column for a stop.
- **The token's ServiceAccount.** If it ever changes (a reinstall under another name), the
  attest's RBAC reads fail and every stop stays owed; nothing is silently reused.
- **Revocation.** A revoked or uninstalled revision never blocks cleanup. The worker runs stops
  and sweeps with the kernel token on the kernel's direct path (`DeviceProviders`), never through
  the child.

### 8.3 Outcomes (Docker §4, mapped)

| Condition | Result |
| --- | --- |
| An attest fact missing or wrong (cluster UID or namespace of the call's engine row, a retired engine, the namespace claim, runtime handler, VAP spec, probe stale, namespace level) | Refused before any send; `device.unavailable` |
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
- **What it lists:** pods, PVCs and NetworkPolicies in the current engine's namespace with
  `capybara.dev/deployment=<deployment.id>`, through the label selector, in pages of 500, after
  an attest of the current engine.
- **What it deletes:** only on positive evidence that matches the E2B rule: the object's
  `capybara.dev/allocation` names an allocation that is dead in PG, by E2B's definition: retired,
  or reserved in phase `no_effect` / `abandoned_unresolved`. It must be seen dead in two runs at
  least 10 min apart, by PG time. It deletes at most 20 per org per run, with the UID precondition, gracefully. An
  object whose labels name no known allocation, or that carries a malformed label, is only
  counted (metric `capybara.device.kubernetes.unknown_objects`). The sweep never deletes on
  missing data.
- **Sightings are durable** in a new org-scoped table `device_kubernetes_inventory_sightings`.
  `device_e2b_inventory_sightings` refuses pod UIDs (its `sandbox_id` regex) and is keyed by an
  E2B route. The new table has:
  - columns `org_id`, `allocation_id`, `engine_id`, `object_kind` (`pod` | `pvc` |
    `networkpolicy`), `object_uid` (uuid), `phase` (`seen` | `deleting` | `outcome_unknown`),
    `first_seen_at`, `last_seen_at`, `attempted_at` and `attempts`;
  - the primary key `(org_id, allocation_id, object_kind, object_uid)`, and a composite FK
    `(org_id, allocation_id)` to `device_provider_allocations(org_id, allocation_id)` `ON DELETE
    CASCADE`, as E2B's sightings;
  - `ENABLE` and `FORCE ROW LEVEL SECURITY` with the `org_scope` policy (`rls_admits(org_id)`) in
    the same migration;
  - registration in the erasure catalog, with the new fingerprint.

  A delete writes `deleting` and `attempted_at` first, and never replays an unclear outcome (the
  E2B rule).
- **One deployment per namespace.** The namespace-wide Role grants `pods/exec` and `delete`, so
  two deployments sharing `capybara-devices` could exec into each other's sandboxes (stdin
  secrets included). The chart writes the claim annotation `capybara.dev/deployment=<deployment.id>`
  on the namespace. Enrollment and every attest require it to equal `deployment.id`, so a second
  deployment pointed at a claimed namespace refuses. The label filter above stays as defence in
  depth; it does not make sharing safe.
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
    runtimeClass: capybara-gvisor
    storageClass: sandbox-block     # block storage; root squash refuses (§5.3)
    storageMinimumMb: 0                  # the class's minimum claim (ACK ESSD: 20480); diskMb rounds up
    egressDeniedCidrs: []                # on top of the closed classes; add non-private pod / Service CIDRs
    apiServerPublicCidrs: []             # the API server's public endpoint (ACK); always denied, probed (§4.2)
    imagePullSecret: ""                  # the name of a Secret in the namespace (ACR); never its bytes
    launchWaitMs: 120000                 # Running + Ready + layout, first pull included
    maxConcurrentExecs: 64               # per replica; over it refuses, never queues
    serviceAccount: capybara-device      # the device pods' SA (no bindings)
```

`apiServerPublicCidrs` goes into the egress proxy's `DENIED_CIDRS` and the policy's `except`
on every publication, whatever the network rules, so open-public cannot reach the API server's
public endpoint. The cluster-internal Service IP and endpoints are private and closed already.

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
| DK1 | core | The migration and code sites below; `provider-transports/kubernetes.ts` (§2, §5, §6); the stop and retirement routes with the first production `verifyStop` (§8); the keyless seam and `cloudStopCredentialRef` (§8.2); the engine table, both CLI paths and their audit (§7); `DeviceKubernetesInventory` and its sightings (§9); a Kubernetes `CloudErasureHost` for org erasure; the device steps and positive controls of the K3 probe job (§4.2); the canonical VAP source and the fixtures shared with H2 (§3) |
| DK2 | plugins | `@capybara-hq/plugin-device-kubernetes` (declarations §2.5, config §10, `images.json`). Image contract additions, each with violating-image tests: `layout` (§5.3), `RLIMIT_NPROC` (§5.4), `version`'s `seccomp` report (§5.5), and `incarnation` on every frame (§5.1). The egress image is unchanged. |
| H2 | core | The device VAP and binding, **generated from DK1's canonical source**, and its parameter ConfigMap. Also: the PSA labels (`enforce=baseline`, `warn` / `audit=restricted`); the namespace claim annotation; the probe RuntimeClasses `capybara-probe-runc` and `capybara-probe-foreign`, which only dry-runs use (no `scheduling`, no `overhead`); default deny; the `capybara-device` SA and PriorityClass; the Role of spec §7.6 plus the read-only ClusterRole of §4.1. |
| K2 | core | The `devices.kubernetes` fields of §10 in `config/schema.ts` |
| (scope item) | both | Services, `openStream`, `privateHosts` (per-grant policy holes) and the in-place network update on Kubernetes. Not committed: the coordinator raises it at the phase 2 milestone. Not in DK1 or DK2. |

**The migration (DK1, one new expand-only file).** Every `provider` and `resource_role` check that
a `device-kubernetes` row meets is widened in it. Checks are dropped and re-added under explicit
names, located through `pg_constraint`. Kubernetes allocations use two roles: `workspace` (the
PVC) and `instance` (the device pod; its egress pod and policy carry the instance's allocation).

| Table (live definition) | Check | Change |
| --- | --- | --- |
| `device_cleanup_routes` (0282:6) | `provider IN ('device-docker','device-e2b')` | adds `device-kubernetes` |
| `device_cleanup_routes` (0282:11) | keyless only for `device-docker` | keyless for `device-docker` or `device-kubernetes` |
| `device_create_intents` (0282:38) | `provider = 'device-docker' OR resource_role = 'instance'` | also `provider = 'device-kubernetes' AND resource_role IN ('instance','workspace')`. No Kubernetes writer today (§7); widened so the checks stay uniform. |
| `device_cleanup_recovery` | Recovery must retain ownership evidence after org erasure | Freeze the original allocation UUID in `kubernetes_allocation_id` for Kubernetes only. Never combine it with E2B evidence or infer it from current ownership. |
| `device_create_intents_unresolved_check` (0293) and `guard_device_create_intent()` (0304) | Only org and platform origins may abandon unresolved work | In a new migration add only keyless Kubernetes. Require platform cleanup scope, an unidentified pending request and an already retired `cluster_lost` engine matching both deployment and engine id. Reject all other keyless transitions to this phase even during erasure staging. Preserve existing receipt and claim checks. |
| `device_cleanup_resources` (0282:211) | `provider IN (…)` | adds `device-kubernetes` (its `engine_resource_id` pattern already admits UUIDs and PVC names) |
| `device_cleanup_lookups` (0282:259) | role check as 0282:38 | as above |
| `device_orphan_records` (0293:247, recreated there; 0282:373/378 are superseded) | `provider IN (…)` | adds `device-kubernetes` |
| `device_orphan_records` (0293:257) | `provider = 'device-docker' OR resource_role IS NULL OR resource_role = 'instance'` | also `device-kubernetes` with `instance` / `workspace` |
| `device_orphan_records` (0293:245-246 column, 0293:259-260 the reason-by-kind `CASE`) | `reason IN (…)`, and `CASE WHEN allocation_id IS NULL THEN reason IN ('erasure_abandoned','key_revoked') ELSE reason IN ('erasure_unresolved','key_revoked','create_multiple','create_unresolved') END` | adds `cluster_lost` to the column **and to both `CASE` branches**, wherever `key_revoked` appears |
| `device_provider_allocations` (0293:102-106, `…_credential_check`) | keyless only for `device-docker` | Re-added as: `credential_origin IN ('org','platform','keyless') AND (credential_origin <> 'keyless' OR (cleanup_credential_ref IS NULL AND provider IN ('device-docker','device-kubernetes'))) AND (cleanup_credential_ref IS NOT NULL OR credential_origin = 'keyless' OR state = 'retired') AND (provider <> 'device-e2b' OR credential_origin = 'platform') AND (provider <> 'device-kubernetes' OR credential_origin = 'keyless')`. The NULL ref for keyless (0293:104) and E2B's platform pin (0293:106) are kept; `device-kubernetes` is pinned to keyless the same way. |
| `device_provider_allocations` (new column) | — | `kubernetes_incarnation text`, checked like 0302's `docker_incarnation` (`provider='device-kubernetes' AND resource_role='instance' AND kubernetes_incarnation <> ''`) |
| `guard_device_provider_allocation()` (0302:18-39) | Only `docker_incarnation` and `docker_config` are exempt from immutability | `CREATE OR REPLACE` with `kubernetes_incarnation` also subtracted from both `to_jsonb` sides, and the same rule as `docker_incarnation`: it may change only to a non-NULL value while `OLD.state` and `NEW.state` are both `bound`. Without this, pinning it after `bind` raises 'Cannot rebind'. |
| `device_work_bindings.device_work_origin` (0302:9-14) | A non-stopped binding has a machine origin, or exactly one of `e2b_allocation_id` / `docker_allocation_id` | New column `kubernetes_allocation_id uuid`. The check is re-added with `kubernetes_allocation_id IS NULL` in the first branch and `num_nonnulls(e2b_allocation_id, docker_allocation_id, kubernetes_allocation_id) = 1` in the second, so Kubernetes exec and tree bindings can be inserted |
| new | — | `device_kubernetes_engines` (§7); `device_kubernetes_inventory_sightings` with RLS (§9); no new stop state: cluster-lost uses `retired_at` without `settled_at` (§7) |

Unchanged on purpose: 0300's `docker_disk_mb` and 0302's `docker_incarnation` stay Docker-only
(the PVC size is the disk limit), and 0294's E2B sightings table is untouched.

**Code sites that hard-code the two providers today** (checked at `121b3fa42`). Each takes
`device-kubernetes` / `kind: "kubernetes"` explicitly, never by an `else` branch:
- `sandbox/provider-transports/contracts.ts:55`, `:98`: the `kind` unions.
- `sandbox/provider-emergency-stop.ts`:
  - `:121-122`;
  - `:215-221`, the keyless refusal;
  - `:233-249`, the route comparison, through `cloudStopCredentialRef`;
  - `:308`, the provider-to-kind ternary, which becomes an explicit map;
  - `:610`, `verifiedDockerExit`, the Docker-only shortcut. Kubernetes takes no such shortcut;
    its stops always run the stop transport;
  - `:773`, the lifecycle-destroyed settle, filtered on `provider = 'device-docker'`. Its
    "retired exact bound instance" rule gets the Kubernetes twin, and the same comment holds: a
    404 is no proof;
  - `:516-519`, the providers `recover()` treats as production;
  - `:633`.
- `sandbox/provider-inspection.ts:6`, `:48`, `:79`, `:95`.
- `sandbox/providers.ts:204`, `:217-218`: the dispatch entry.
- `sandbox/sandbox.service.ts:1399`, `:1862`, `:3917`.
- `erasure/cloud-keys.ts:236-241`: the keyless pin, Docker-only today, so Kubernetes stops would
  never discharge.
- `erasure/cloud-staging.ts:139`, `:155`.
- `erasure/cloud-recovery.ts:183` (the inventory kind; adds `kubernetes_pods_pvcs_policies`),
  `:211`, `:459`.
- `erasure/cloud-credential-retire.ts:184`, `:361`; `erasure/cloud-credentials.ts:162`.
- `erasure/worker.ts:112`: `CloudErasureHost` is bound to `E2bCloudErasure` only, and becomes a
  per-provider dispatch.
- `extensions/isolated/`:
  - `admission.ts:521-523`;
  - `revision.ts:933`, `:1320`, `:2000-2042`;
  - `tier.ts:302-315` (the exact npm name `@capybara-hq/plugin-device-kubernetes`);
  - `codecs/device-provider.ts:116-161` (the transport's methods and declarations);
  - `device-provider-broker.ts:60`, `:142`, `:265-283`, `:492`;
  - `device-provider-credentials.ts:23`, `:50`, `:68`, `:85-176`;
  - the engine rows in `device-docker-host.ts:371-391`, which get a Kubernetes twin.
- `extensions/host.ts:6000`, `extensions/instance.ts:287`, `extensions/execution-realm.ts:103`.
- `devices/grant-worker.ts:110`, `:284`; `device-access/viewer.ts:792`.
- `db/kernel-schema.ts:3931`: the provider type.

Tests (DK1 and H2):
- golden step bodies for every row of §6.2;
- the VAP fixtures of §3 and §4.2, each a named fixture:
  - a device pod conforming in every other way must be **refused** when its `runtimeClassName`
    is `runc`, is outside the configured gVisor set, or is missing;
  - baseline plus the VAP must refuse an extra capability, privilege escalation and hostPath;
  - an `UPDATE` that changes a pinned field, an added ephemeral container, and a foreign
    `imagePullSecrets` entry must be refused;
  - DK1's builder output must be admitted;
- the probe counts a refusal only when it names `capybara-device-shape` or PodSecurity. A refusal
  by anything else fails it, and so does a refused positive control;
- the attest refuses on each of these, one at a time:
  - a policy or binding that differs from the canonical source (`failurePolicy: Ignore`,
    `validationActions: [Warn]`, a `matchResources` that misses the namespace);
  - a namespace claim of another deployment;
  - a config namespace that differs from the engine row's.

Further DK1 tests:
- **`verifyStop`:**
  - holds on 404 and on another UID in the target engine's namespace;
  - does not hold on a terminating pod with the target UID;
  - does not hold for a target of a retired engine, or after a cluster UID or namespace change.
- **Cluster lost:** `--cluster-lost` follows the `key_revoked` steps:
  - allocations `retired`;
  - evidence `retired_at` with `settled_at` still NULL;
  - `engine_unauthorized_at` on the device;
  - `cluster_lost` orphans inserted (allocation and resource kinds both pass the `CASE`);
  - one audit event.

  Org erasure then completes.
- **Plain re-enrollment is refused** for each blocking row of §7: a deleted device, an orphan, a
  recovery row and a lookup row.
- **Reservation race:** a reservation racing a cluster-lost commit refuses and never writes the
  retired `engine_id`.
- **Migration:** a Kubernetes exec binding inserts (`device_work_origin`), and
  `kubernetes_incarnation` can be pinned after `bind`.
- **Exec:** a result from a pod whose UID changed before or after the stream is unknown; a frame
  with a stale `incarnation` is refused by the agent; frames are refused past the limits and on a
  wrong subprotocol.
- **No force delete:** a unit check on every DELETE body.
- **Republication:** under the lease with the UID precondition, and no route during the gap.
- **Keyless:** NULL ↔ `""` only through `cloudStopCredentialRef`.
- **Sweep:** a dead allocation seen twice in durable sightings is deleted, a live one kept, and
  unknown objects counted.
- **Enrollment races:** one row and one audit event.

Container tests run against the fake API server (C1's `startFakeKubernetes`, extended with exec,
PVCs, NetworkPolicies and admission dry-runs). Live tests on k3s run only with
`CAPYBARA_TEST_K8S_KUBECONFIG`.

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
- **Migrations:** one new expand-only migration. It widens every provider and role check that
  `device-kubernetes` meets and adds the platform engine table (no `org_id`, no extension
  grant). It also adds the org-scoped sightings table, which ships, enables and forces its RLS
  policy in the same migration. Applied migrations are immutable.
- **Config:** the `devices.kubernetes.*` fields are `platformOnly` and not hot; K2 adds them.
- **Plugins and the catalog:** the images and `agentDigest` are pinned inside the reviewed
  archive, and the operator's VAP parameters must equal them.
- **Tests:** new unit and container tests join their lists, and none uses a fixed sleep.
- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
