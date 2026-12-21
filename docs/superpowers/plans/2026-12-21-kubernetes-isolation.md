# Plan: Runtime and Deployment

[Revision 4](../specs/2026-12-21-kubernetes-isolation-backend-design.md) covers a one-command
personal trial without general extension isolation, Docker Compose with gVisor, and self-managed Kubernetes with
gVisor. Extensions and conversation devices share the deployment's sandbox backend. ACK,
runv and managed-cluster qualification are deferred.

## Decisions taken here (within the plan's remit; recorded, not asked)

- **Two phases, two integration branches.**
  - Phase 1 is `feat/k8s-iso-p1-engine-runsc` (B1, E1–E5).
  - Phase 2 is `feat/k8s-iso-p2-kubernetes` (C1, K1–K4, H1–H3, DK1–DK2). It branches from phase 1
    once B1 has landed there, and is rebased when phase 1 merges.
  - P1 and P2 ship independently from `main` in separate PRs.
- **An in-house Kubernetes client** (`packages/kernel/src/kubernetes/`), not `@kubernetes/client-node`.
  - It needs only a handful of resources: pods, leases, PVCs, NetworkPolicies, resource quotas,
    TokenReview, SelfSubjectAccessReview, watch and WebSocket exec.
  - It follows the same policy as the in-house Engine client: strict parsing, bounded responses,
    and no transitive dependency tree in the kernel.
  - It authenticates only in-cluster: the token file is re-read on rotation and the CA file is
    pinned.
- **Shared-file ownership in phase 2.**
  - `docker/extension-sandbox-entry.mjs` belongs to E2 in wave 1 and to K1b in wave 2, never to
    two tasks in the same wave.
  - `host.ts` belongs to B1, then to K2.
  - `config/schema.ts` belongs to E1 in phase 1 and to K2 in phase 2. DK1 hands its `devices.kubernetes`
    fields to K2's schema edit.
  - `errors.ts` and the i18n catalogues belong to the task that owns `host.ts` in that wave.
- **E1 does not depend on #2456** (parked by the maintainer). E1 keeps the userns Engine,
  adds runsc next to it (exact `["--oci-seccomp"]`, refusing SELinux-labelling Engines), makes the
  single shared Engine opt-in and keeps the two-Engine layout the default. Its release note says
  what happens to paired device-docker on a single Engine until E3.
- **E3 enables shared pairing** under gVisor. E5 waits for E3 and E4 on test hosts.
- **DK1a is merged as its own addendum** (reviewed by the #2312 coordinator); DK1 implements it.
  The Kubernetes erasure host reuses E2B's `clear` predicate, pinned by a test.
- **`helm-smoke` does not run on PRs.** It runs on `main` and nightly, because it needs a VM-sized
  runner with k3s and runsc. On PRs, `helm lint`, `kubeconform` and `check:helm-chart` gate the chart.
- **The device-kubernetes protocol details** (agent frames over `pods/exec`, stop evidence,
  suspend on PVC, the cleanup credential) are the device line's. DK1's plan entry fixes only the
  cluster objects and the transport's place; the device owner writes a short addendum in DK1's
  task branch before code, and it is reviewed with DK1.

## Owners

| Owner | Who | Tasks |
| --- | --- | --- |
| Isolation kernel | Codex area owner (most capable model for its high-risk tasks) | B1, E1, E2, K1, K1b, K2, K3 |
| Kubernetes platform | Codex area owner | C1, H1, H2, H3, the docs rewrite in K4, acceptance runs E4 / K4 with the coordinator |
| Device on Kubernetes | Codex area owner, co-owned with the device line (its owner reviews each task) | E3, DK1, DK2 |
| Web | Codex | P1 |
| Personal deployment | Codex | P2 |
| Docs touch-ups | Antigravity (small) | README edits after each phase, under the platform owner's review |

Reviews use the skill's tiers. **High**: reviewed alone by the most capable model, given the code
and the spec, never the implementer's conclusions. **Normal**: one batched review per wave and area.
**Docs**: the coordinator's own read. Each task gets at most two fix rounds.

## Wave plan

The ledger lives in `.superpowers/sdd/k8s-isolation/progress.md` in the phase 1 integration
worktree. It is moved to the phase 2 integration worktree when phase 2 opens.

| Wave | Task | Depends on | Risk | Owner |
| --- | --- | --- | --- | --- |
| 0 | B1 backend interface | none | normal (`isolation-load` CI) | isolation kernel |
| 0 | C1 Kubernetes client + fake API server | none | high | platform |
| 0 | H1 chart: roles, migrations, config, secrets, probes | none | normal | platform |
| 0 | P1 personal-mode notice | none | normal | web |
| 1 | P2 personal launcher | none | high | personal deployment |
| 1 | E1 guard `runsc` next to userns, stage volume | B1 | high | isolation kernel |
| 1 | E2 entry profiles (`runsc`, `kubernetes`), rlimits | B1 | high | isolation kernel (separate implementer from E1) |
| 1 | K1 link, kernel side | B1, C1 | high | isolation kernel (third implementer) |
| 1 | DK1a device addendum (device line) | C1 | docs | device |
| 2 | E3 pairing probe for one Engine | E1 | high | device |
| 2 | K1b link, entry bridge and `fetch` | K1, E2 | high | isolation kernel |
| 2 | K2 `KubernetesBackend` | B1, C1, K1 | high | isolation kernel |
| 2 | DK1 `kubernetesTransport` | C1, DK1a | high | device |
| 2 | K3a device probe target loader | none | high | isolation kernel |
| 3 | K3 readiness probes | K2, K3a | high | isolation kernel |
| 3 | H2 chart isolation and device objects | H1, K2, DK1 | high | platform |
| 3 | DK2 plugin `device-kubernetes` (plugins repo) | DK1 | high | device |
| 3 | E4 dedicated-server acceptance (Alibaba Cloud Linux 4 + Ubuntu) | E1, E2, E3 | acceptance | platform + coordinator |
| 4 | H3 CI: `helm`, `check:helm-chart`, `helm-smoke`, chart release | H1, H2 | normal | platform |
| 4 | E5 remove the dedicated userns Engine | E4 | normal | isolation kernel |
| 5 | K4 k3s + gVisor acceptance; docs rewrite | K1b, K2, K3, H2, H3, DK2 | acceptance | platform + coordinator |

Phase 1 qualifies B1 and E1–E3 together in E4 before retiring the dedicated Engine in E5.

## Tasks

### B1: the backend interface (normal)

- **Files:**
  - `isolated/sandbox.ts`, wrapped by `isolated/backends/engine.ts`;
  - new `isolated/backend.ts`;
  - `isolated/lanes.ts`, at the `startSandbox` seam;
  - `isolated/pg-multiplexer.ts`, where `openLane` returns a `PgLaneAttachment`;
  - `extensions/host.ts`, whose budget, sweep and session calls go through the backend;
  - `isolated/status.ts`.
- **Produces:**
  - the `SandboxBackend`, `SandboxStartOptions` and `PgLaneAttachment` interfaces of spec §3;
  - `EngineBackend`, whose requests are byte-for-byte today's.
- **Tests:**
  - The existing isolated suites pass unchanged.
  - A new unit test: the multiplexer serves a lane through `accept(stream)` on a `PassThrough`
    pair, with lease auth refusing a foreign token.
  - Golden tests: `EngineBackend` sends the same Engine request bodies as before (recorded fixture).

### C1: Kubernetes client and fake API server (high)

- **Files:**
  - new `packages/kernel/src/kubernetes/` (`client.ts`, `watch.ts`, `exec.ts`, `in-cluster.ts`);
  - new `packages/testing/src/fake-kubernetes/`, exported as `startFakeKubernetes`.
- **Produces:**
  - a typed client for the spec's resources;
  - WebSocket exec (`v5.channel.k8s.io`, stdin/stdout/error channels, bounded frames);
  - TokenReview and SelfSubjectAccessReview;
  - a fake server that keeps pods, leases, quotas (with admission refusals), PVCs and
    NetworkPolicies, issues tokens for TokenReview, applies a pluggable admission hook (to run the
    VAP fixtures), and runs a scripted exec.
- **Tests (unit, red first):**
  - Oversized responses are refused.
  - A rotated token file is re-read.
  - The CA is pinned.
  - A watch resumes from `resourceVersion` and restarts on 410.
  - Exec frames are split and joined at the limits.
  - A non-JSON error body never leaks into a message.

### H1: chart base (normal)

- **Files:** new `docker/helm/capybara/` (Chart, values, templates for the four roles, Services,
  HPAs, PDBs, ConfigMap, migrations hook Job, NetworkPolicies for api/gateway), and
  `docker/helm/test/` (test PostgreSQL with TLS, Valkey, SeaweedFS).
- **Rules:**
  - Secrets come only from existing Secrets mounted as files (#2454).
  - `db.migrationUrl` goes only to the Job.
  - Images are pinned by digest.
  - Probes and grace periods follow README.md:2514-2572.
- **Tests:** `helm lint`; `helm template` for isolation off, with snapshot files checked in; no
  rendered `Secret`.

### P1: personal-mode notice (normal)

- **Files:** the isolation status card and the extension review page in `apps/web`; the i18n
  catalogues (zh, en). Use `not_configured` for a generic warning only. PS5 requires verified
  personal storage status before naming the mode.
- **Tests:**
  - A web test renders the notice when no backend is configured and hides it otherwise.
  - The zh copy passes `check:i18n` (平台, 智能体).

### P2: one-command personal trial (high)

Release is gated on [PS0–PS6](2026-12-21-personal-storage-service.md). The original launcher
failed live acceptance because a serving role cannot load the required store without isolation.
The storage-only service keeps the general extension profile unconfigured.

- **Files:** new `docker/personal.sh`, `docker/compose.personal.yaml` and
  `docker/test/personal-smoke.sh`, plus the README quickstart. Keep its Compose project,
  volumes and private state separate from the server deployment.
- **Consumes:** release image pins, file secrets, bootstrap, setup and the model-fake flow.
  The script implements §6 and never changes the server defaults or grants full access.
- **Tests:** render without any Docker socket variables. Assert loopback-only web, no host socket
  mounts or general sandbox services, no secret output and owner-only state. Exercise conflicting ports,
  missing secrets and a failed readiness check. Run §10 on a clean Mac and confirm the second
  invocation preserves the first conversation. Review the launcher and secret handling together.

### E1: guard `runsc` and the stage volume (high)

- **Files:**
  - `isolated/engine-proxy.ts` and `engine-policy.ts` (`HostConfig.Runtime: "runsc"`);
  - `isolated/backends/engine.ts`, where `assertEngineRuntime` takes the configured runtime:
    `runsc` requires `Runtimes.runsc` with `runtimeArgs` exactly `["--oci-seccomp"]` and no SELinux
    labelling; `userns` keeps today's checks;
  - `docker/compose.extension-isolation.yaml` and an opt-in single-Engine overlay (the guard on the
    Compose Engine socket, the stage as a named volume). The two-Engine layout stays the default;
  - `config/schema.ts`.
- **Tests:**
  - The guard refuses an Engine without `runsc`, or with `runsc` but no `--oci-seccomp`.
  - The create body carries the runtime.
  - The post-create inspect refuses a container whose runtime is not `runsc`.
  - `pnpm check:compose-sandbox` still holds.
  - `isolation-load` runs on the PR.

### E2: entry profiles (high)

- **Files:**
  - `docker/extension-sandbox-entry.mjs`;
  - an exec wrapper in `docker/kernel.Dockerfile`'s runtime stage that sets the rlimits.

  The profile argument in the guard's argv is E1's edit to `engine-policy.ts`; E2 only reads it
  (shared file, wave 1).
- **Produces:** the `engine-runsc` and `kubernetes` profiles. Both:
  - replace `user_namespace` with `sandbox_kernel`;
  - set `nofile 128`, `core 0` and `nproc 32` for the worker.

  `kubernetes` additionally changes the `network` check to "exactly one interface".
- **Tests:**
  - The entry's unit harness, which feeds `/proc` and `/sys` fixtures to each profile: every check
    fails closed on a looser value.
  - The resource smoke (`docker/test/extension-resource-smoke.mjs`) runs under `runsc` on a
    disposable Linux Engine. The pinned gVisor signal is recorded in the test.

### K1: the link, kernel side (high)

- **Files:** new `isolated/link/` (`listener.ts` for TLS 1.3 with an ephemeral P-256 certificate,
  `auth.ts` for TokenReview against the expected pod name and UID, `streams.ts` for `package`, `rpc`
  (exactly one), `pg` (bounded) and `diag`).
- **Consumes:** C1's client and B1's `PgLaneAttachment`.
- **Tests:**
  - A token for another pod UID, an audience other than `capybara-sandbox`, or another service
    account is refused.
  - A second `rpc` stream is refused.
  - A `pg` stream with a wrong link secret is refused.
  - A slow TokenReview hits the auth deadline.
  - Destroying the link ends every stream at once.

### K1b: entry bridge and `fetch` (high)

- **Files:** `docker/extension-sandbox-entry.mjs` (the `fetch` mode and the bridge on
  `/run/extension-rpc.sock` and the PG socket), with `child.ts` unchanged.
- **Tests:**
  - The certificate pin is enforced: a different certificate is refused before the token is sent.
  - `fetch` refuses an archive whose digest differs from argv, and a link or special file in the
    archive.
  - On link loss the entry kills the worker and exits.

### K2: `KubernetesBackend` (high)

- **Files:**
  - new `isolated/backends/kubernetes.ts` and `pod-builder.ts`;
  - a Lease renewer, plus a `@LockedInterval` sweep in `WorkerModule`;
  - `extensions/host.ts` and `config/schema.ts`, including DK1's `devices.kubernetes` fields;
  - `docs/config.md` regenerated.
- **Tests:**
  - The pod builder's output passes the VAP fixtures (shared with H2).
  - Quota 403 maps to `budget` or `sandboxes`; unschedulable past the wait maps to `launches`, and
    the pod is deleted.
  - `close()` destroys the link before it deletes the pod, and a failed delete raises the
    unconfirmed-cleanup retry.
  - Sweep decisions: an expired Lease is deleted; a terminal pod is deleted; an orphan older than
    60 s is deleted; a live owner's pod is kept.
  - A dual-replica container test against the fake API server: one replica dies, and the other's
    sweep removes its pods.

### K3: readiness probes (high)

DK1 exports `runDeviceProbe({ db, txHost, config, deploymentId, targets }, signal): Promise<boolean>`
and `DeviceProbeTargets` from `sandbox/kubernetes/device-probe.ts`. DK1 owns device results
in the platform table `device_kubernetes_probe`. K3 passes a `TransactionHost` for the
result writer only. Perform network checks outside transactions. Commit success or
failure in a separate `requires_new` transaction. The read-only `attestDeviceCluster`
does not take a transaction host. K3 owns separate extension results, injects
`() => Promise<SandboxProbe>` into K2 (closed when absent) and calls the device probe at
startup and from the ten-minute locked job. Verify cluster UID, namespace and policy digest
including normalized targets at every device attest. Require a matching success no older
than 20 minutes. Failure supersedes prior success. Reject absent or unverifiable records.

K3a delivers the shared loader before DK1 integration. H2 mounts an immutable read-only
snapshot at `/run/capybara/device-probe-targets.json`. This is platform-only, restart-only
configuration. Reject missing, oversized or malformed input, unknown keys, invalid IPs,
ports and non-53 DNS ports in focused tests. K3a exports `loadDeviceProbeTargets(): Promise<DeviceProbeTargets>`
from `packages/kernel/src/kubernetes/device-probe-targets.ts`. Use that loader for probe
and attest, with the type defined by K3a and re-exported by DK1. Each of `kernel`,
`private`, `dns` and `public` has a literal IP `host` and integer `port` from 1 through
65535. Use the kernel Service, a dedicated private TCP responder, cluster DNS (UDP and TCP
53) and an operator-controlled public test endpoint without credentials or a third-party
default. Require positive reachability controls from an authorized path before accepting
denials. Missing or unverifiable controls fail closed. Keep the additional §4.2 device tests.

- **Files:** `isolated/backends/kubernetes-probe.ts`, `status.ts`, and the probe pod mode of the
  entry (shared with K1b's file, so this runs in wave 3, after K1b).
- **Tests:**
  - Each check fails in its own way on the fake: a missing verb, a wrong runtime-class handler, a
    dry-run that is admitted (so the policy is missing), a probe pod that reaches the forbidden port.
  - The result is stored in PG and served on the card.
  - Re-probing every 10 minutes is a locked interval.

### DK1a and DK1: `kubernetesTransport` (high)

- **Files:**
  - DK1a: an addendum under `docs/superpowers/specs/`, by the device line;
  - DK1: new `sandbox/provider-transports/kubernetes.ts`; `contracts.ts` (`transport.kind:
    "kubernetes"`); the stop verifier; the device orphan sweep; enrollment of the cluster identity.
- **Tests:**
  - The step bodies are golden-tested against §7.2.
  - The egress pod is recreated on republication, and the device has no route while it is absent.
  - `verifyStop` holds by UID.
  - The sweep deletes the pods and PVCs of a dead allocation and keeps a live one.
  - Exec frames respect the Docker limits.
  - Container tests against the fake API server.

DK1 owns minimal C1 additions in `client.ts` and `types.ts`. Get the named parameter
ConfigMap, dry-run PVCs and both NetworkPolicies, retain the full NetworkPolicy spec and
support paginated inventory with limit and opaque continuation. Test multiple pages and
expired or repeated tokens. Never treat an incomplete inventory as evidence of absence.

### E3: pairing for one Engine (high)

- **Files:** the device-engine guard's peer probe and the pairing design delta
  ([Engine pairing](../specs/2026-12-12-device-engine-pairing-design.md)), by the device line.
- **Tests:** With one daemon and both on `runsc` the attest succeeds. With one daemon and the
  device on `runc` it refuses. With distinct daemons it behaves as today.

### H2: chart isolation and device objects (high)

Render two dry-run RuntimeClasses, `capybara-probe-runc` (handler `runc`) and
`capybara-probe-foreign` (handler `runsc`), both without scheduling or overhead. Reject
either reserved name in extension and device runtime settings in the chart and kernel.
Test both fixtures against an existing class and require rejection by the intended VAP.
A missing class or another admission error fails the probe. Render device default-deny
with `podSelector: {}` and `policyTypes: [Ingress, Egress]` in that order.

Generate the `capybara-device-shape` ConfigMap with exactly `sandboxImage`, `egressImage`,
`agentDigest`, `imagePullSecret`, `runtimeClass`, `storageClass` and `serviceAccount` data
keys. Grant get by name only. Use the DK1 rules label encoding, the unpadded base64url
SHA-256 digest with a lowercase `r` at each end. Provide the K3 target file described above.

Use these sources under `packages/kernel/src/` for the H2 fixtures and chart generation.
Compare rendered resources against the integrated builders before publishing.

- K2 `extensions/isolated/backends/pod-builder.ts` exports
  `buildSandboxPod(config, image, owner, lane, fingerprint, digest)`. Expect labels
  `capybara.dev/sandbox=true` and `capybara.dev/lane=<uuid>`, init container `fetch`,
  main container `extension`, one second termination grace and the main token mount
  after the parent `/run` mount. Check the shared K2 fixture at
  `packages/kernel/test/fixtures/kubernetes-sandbox-pod.json`.
- DK1 `sandbox/kubernetes/device-shape-policy.ts` exports
  `deviceShapePolicy(config: DeviceKubernetesConfig)` returning `{ policy, binding }`.
  Generate the proxy IP block exceptions from the mandatory closed classes plus
  `config.egressDeniedCidrs` and `config.apiServerPublicCidrs`. Test both inputs.
- DK1 `sandbox/kubernetes/device-probe.ts` exports
  `deviceFixtures(config: DeviceKubernetesConfig, pins, deploymentId: string)`.
  Pass the three string pins `sandboxImage`, `egressImage` and `agentDigest`. Test
  `objects.instance`, `objects.egress`, `objects.pvc` and both `objects.policies`.
  Each `negative` entry supplies `name`, `kind` (pod, policy or pvc), `body` and a boolean
  `psa`. Check the intended denial source for every case.

- **Files:** `docker/helm/capybara/templates/isolation/` and `templates/devices/`.
- **Tests:**
  - Rendered VAPs run against shared fixture pods: K2's and DK1's builder outputs are admitted, and
    every spec fixture violation is denied.
  - Test both per-device policies against DK1 fixtures, including swapped roles and extra rules.
  - The Roles hold exactly the verbs of spec §5.1 and §7.6.
  - The NetworkPolicies match §5.7 and §7.4.

### DK2: the plugin (high, plugins repo)

Ship `images.json` at the reviewed package root. Require exactly `sandboxImage` and
`egressImage` as complete digest-pinned image references and `agentDigest` as 64 lowercase
hex characters. DK1 reads only the verified revision. Test the packed archive with the broker.
Select both platform manifests for the same target architecture from verified release
indexes. Keep the index and config digests as provenance. Pin the platform manifests in
the package and render those exact references in H2. K4 checks the device, layout and
egress container image IDs against those pins. A mismatch blocks admission.
Keep the instance image contract for `/usr/bin/python3 -I` with the socket module.
Verify the pinned image through exec in K4. A missing interpreter fails the device probe.

- **Scope:** `@capybara-hq/plugin-device-kubernetes`, the same shape as device-docker's isolated
  placement: declarations, config fields, and the catalog marking.
- **Release:** it follows the plugins repo's release train. Core bumps the plugin pin when DK1 is
  merged.

### H3: CI (normal)

- **Files:**
  - the `helm` job in `.github/workflows/ci.yml` (only the job; the plan lives in `affected.ts`);
  - `tools/ci/src/affected.ts` and `tools/ci/README.md`;
  - `tools/checks/src/helm-chart.ts` with its violating fixtures (red first) and an entry in
    `tools/checks/README.md`;
  - `helm-smoke` on `main` and nightly;
  - chart packaging in `release.yml`.
- **Tests:** the check's fixtures; `affected.ts` unit tests for the new paths.

### E5: remove the dedicated userns Engine (normal, after E4)

- **Removes:**
  - the userns and rootless checks;
  - the dedicated-Engine phases and second-socket handling in `docker/isolation-host/setup.sh`;
  - the `CAPYBARA_EXTENSION_ENGINE_SOCKET*` variables;
  - the README sections on the dedicated Engine.
- **Stays:** the guard and its state checks.
- **Tests:** the `setup.sh` precheck tests are updated; the doctor command no longer reports userns.

## Acceptance (from spec §10)

- **E4:** an Alibaba Cloud Linux 4 test host and an Ubuntu host from the maintainer. The coordinator
  runs it with the platform owner. Results go in `docs/superpowers/plans/kubernetes-isolation-live-acceptance-checklist.md`
  (written in wave 3).
- **K4:** k3s + gVisor on a disposable VM, steps 1–8.
- **P2:** clean laptop trial (§10). No acceptance on load1/2/3, prod or dev.

## Verification ladder

| Step | Who | Gate |
| --- | --- | --- |
| Task | implementer | its focused tests (red first for logic), package typecheck, lint |
| Wave | coordinator | `pnpm verify --fast` on the integration branch |
| PR | CI | `ci-ok`; `isolation-load` for phase 1; the `helm` job for phase 2; changesets for `@capybara-hq/capybara` (images, chart) and the testing package |
| Phase | coordinator | release train, then E4 (phase 1), K4 (phase 2) |
