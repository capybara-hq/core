# Plan: Runtime and Deployment

[Revision 4](../specs/2026-12-21-kubernetes-isolation-backend-design.md) covers a one-command
personal trial without isolation, Docker Compose with gVisor, and self-managed Kubernetes with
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
  single shared Engine opt-in and keeps the two-Engine layout the default. The shared overlay needs
  one administrator provisioning step (§4.1 amendment). Pairing and lane startup must both pass.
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
| Isolation kernel | Codex area owner (most capable model for its high-risk tasks) | B1, E1c, E1, E2, K1, K1b, K2, K3 |
| Kubernetes platform | Codex area owner | C1, H1, H2, H3, the docs rewrite in K4, acceptance runs E4a / E4 / K4 with the coordinator |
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
| 0 | E4a actual runsc start and synthetic RPC and PG exchanges | approved fixtures only | feasibility | platform + coordinator |
| 0 | E1c shared guard identity and storage contract | §4.1 design | high, independent | isolation kernel |
| 1 | E1 guard `runsc` next to userns, verified external state binds | B1, E4a pass, E1c review | high | isolation kernel |
| 1 | E2 entry profiles (`runsc`, `kubernetes`), rlimits | B1 | high | isolation kernel (separate implementer from E1) |
| 1 | K1 link, kernel side | B1, C1 | high | isolation kernel (third implementer) |
| 1 | DK1a device addendum (device line) | C1 | docs | device |
| 2 | E3 pairing probe for one Engine | E1 | high | device |
| 2 | K1b link, entry bridge and `fetch` | K1, E2 | high | isolation kernel |
| 2 | K2 `KubernetesBackend` | B1, C1, K1 | high | isolation kernel |
| 2 | DK1 `kubernetesTransport` | C1, DK1a | high | device |
| 3 | K3 readiness probes | K2 | high | isolation kernel |
| 3 | H2 chart isolation and device objects | H1, K2, DK1 | high | platform |
| 3 | DK2 plugin `device-kubernetes` (plugins repo) | DK1 | high | device |
| 3 | E3b shared runsc admission | E3 | high | device |
| 3 | E4 shared Engine start, UDS and deployment acceptance (Alibaba Cloud Linux 4 + Ubuntu) | E1, E2, E3, E3b | acceptance | platform + coordinator |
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
  catalogues (zh, en). Use the existing `not_configured` state without a kernel change.
- **Tests:**
  - A web test renders the notice when no backend is configured and hides it otherwise.
  - The zh copy passes `check:i18n` (平台, 智能体).

### P2: one-command personal trial (high)

- **Files:** new `docker/personal.sh`, `docker/compose.personal.yaml` and
  `docker/test/personal-smoke.sh`, plus the README quickstart. Keep its Compose project,
  volumes and private state separate from the server deployment.
- **Consumes:** release image pins, file secrets, bootstrap, setup and the model-fake flow.
  The script implements §6 and never changes the server defaults or grants full access.
- **Tests:** render without any Docker socket variables. Assert loopback-only web, no socket
  mounts or sandbox services, no secret output and owner-only state. Exercise conflicting ports,
  missing secrets and a failed readiness check. Run §10 on a clean Mac and confirm the second
  invocation preserves the first conversation. Review the launcher and secret handling together.

### E4a runtime feasibility before E1

The E4 platform owner and coordinator use only the assigned E4 hosts and existing approved
images or disposable fixtures. This probe depends on neither the E1 fix nor E1c consumers.
Record the host, build, image, exact `["--oci-seccomp"]` arguments and sanitized responses.
Use the existing fixed v1.44 bind policy. A failed or unknown result blocks E1 implementation.
Keep design review independent of probe progress. The inside-root refusal is the control.
The positive gate uses outside-root sources and must pass both socket cases.

1. **Diagnose first.** Check the [full runtime bundle](../../deploy/shared-runsc-state.md#install-the-complete-runtime)
   from the daemon namespace. Record the pinned archive and installed helper hashes,
   layout and executable modes. Require constrained startup and teardown without changing
   the registered path mode or arguments. With approved synthetic fixtures compare private,
   nonrecursive read-only package and socket binds inside and outside DockerRootDir.
   Separate create, inspect and start responses. Capture the sanitized daemon response
   and correlated runtime diagnostics for the unresolved start 400. Do not attribute it
   to UDS without evidence. Stop qualification on failure. Never add host-uds or relax
   propagation, seccomp, labels or runtime checks to obtain a pass.
2. **Synthetic UDS.** Start host listeners with unique challenges. Run the sandbox client
   under the exact approved runtime. Prove actual start and verify the original listeners
   after same-mount rename, first RPC alone and then simultaneous RPC and PG. Require
   distinct request and reply challenges on each socket.
   Check host and fixture device/inode continuity. Guest inode numbers may be virtualized.
   Require bidirectional exchanges through the short targets, including long vault sources.
   Verify package reads, denied writes, absent siblings and no child mount exposure.

### E1c shared guard contract

Review [the contract](../../deploy/shared-runsc-contract.md) independently as a high-risk
task before implementing its producers or consumers. Cover the projected `/info` schema,
owner and generation headers, scoped inventory and actions, reservation routes and exact
HAProxy allowlists in production and testing. Check bounded persistence, cancellation,
replay, simultaneous claims on the last byte or inode, guard restart at each transition,
orphan attribution, old generations and recovery with no free space. No fixed replica cap.
Return any change of authority or mapping support for a maintainer decision.

Require the following contract tests before accepting E1 consumers.

- Capture normal teardown and delayed retries after a known ID. Assert only the full ID
  reaches the guard and daemon. Lose a create response, reuse its name under the same
  owner and deliver a late cancellation. Change reservation, slot, sequence and intent
  independently. No successor may be inspected for mutation, stopped or uncharged.
  Cover cancellation before dispatch, during dispatch and after a lost cancellation reply.
- Crash after exclusive RPC mkdir, after listen and after publication. Restart a different
  replica sharing the UID. Advance time past the legacy sweep threshold. Require the
  original charge, no foreign removal and no second scratch directory on grant retry.
- Simulate loss of power by rolling back unsynced directory entries independently for
  each parent of rename, unlink and rmdir. Inject sync failure and interrupt each side of
  ledger commit. Verify retained charges across restart, no double credit and eventual
  release only after the guard verifies the namespace and completes every sync.
- Exercise the complete 429 storage payload for each dimension at reserve and expansion,
  malformed variants, cancellation during backoff, prewarm, deadline expiry and both
  existing capacity and unverified-state 503 responses. Assert no transport retries.
- Replay identical requests through production and test HAProxy configs. Accept only
  exact reservation methods and raw targets. Require proxy 403 and zero guard calls for
  query strings including empty ones, wrong methods, malformed UUIDs and path variants.
  Verify the guard independently rejects the same invalid inputs.

### E1: guard `runsc` and verified state binds (high)

- **Files:**
  - `isolated/engine-proxy.ts` and `engine-policy.ts` (`HostConfig.Runtime: "runsc"`);
  - `isolated/backends/engine.ts`, where `assertEngineRuntime` takes the configured runtime:
    `runsc` requires `Runtimes.runsc` with `runtimeArgs` exactly `["--oci-seccomp"]` and no SELinux
    labelling; `userns` keeps today's checks;
  - `docker/compose.extension-runsc.yaml` for the opt-in shared Engine (the guard on the
    Compose Engine socket, the [provisioned state tree](../../deploy/shared-runsc-state.md)).
    Preserve the default two-Engine layout and its state handling.
  - `isolated/engine-proxy-main.ts`, `engine-binds.ts`, `engine-vaults.ts`, `sandbox.ts` and
    `pg-multiplexer.ts` for startup, sweep ordering, socket identities and path limits.
  - Deployment preflight, overlay checks and guard fixtures, including
    `packages/testing/test/extension-engine-proxy.container.test.ts`.
  - `config/schema.ts`.
- **Order.** Independently review the §4.1 amendment and deployment design before product
  changes. Require E4a to resolve the start 400 and pass both socket probes first. Do not infer
  a fix from create success. Return any runtime permission change, new host service, new
  authority or deployment restriction for a decision. Review any new guard protocol as a
  separate contract before consumers. Require independent high-risk implementation review.
- **Mount work.** Replace only shared state volume resolution and initialization. Enforce
  the installation evidence and startup gates, same-mount rename and exact v1.44 request
  and inspect contract. Confirm aggregate storage bounds before admission. Preserve the
  guard key, probe, upstream PG and dedicated Engine paths.
- **Tests:**
  - The guard refuses an Engine without `runsc`, or with `runsc` but no `--oci-seccomp`.
  - The create body carries the runtime.
  - The post-create inspect refuses a container whose runtime is not `runsc`.
  - Red first with a fake Engine and filesystem fixtures. Assert exact sources, targets,
    read-only, NonRecursive and rprivate with and without PG. Reject substituted inodes,
    mismatched inspect, parent mounts, stale volume settings and missing or writable evidence.
  - Prove invalid isolation startup never sweeps, stages or admits isolation work.
    Verify unrelated jobs and healthy replicas continue. Check mapped identities, setgid,
    traversal and negative access. Fail on missing mapping proof. Cover restart, stale generation,
    wrong daemon, shadow mounts, scale-up over budget, interrupted cleanup and both exhaustion
    modes. Verify default userns requests and deployment rendering remain unchanged.
  - Test R at 54 and 55 UTF-8 bytes, multibyte names, port 65535, long absolute and relative
    directories and a long project name. Reject derived overrides. A long project name
    alone must leave the fixed paths unchanged.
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

### E3: pairing for one Engine (high)

- **Files:** the device-engine guard's peer probe and the pairing design delta
  ([Engine pairing](../specs/2026-12-12-device-engine-pairing-design.md)), by the device line.
- **Tests:** With one daemon and both on `runsc` the attest succeeds. With one daemon and the
  device on `runc` it refuses. With distinct daemons it behaves as today.

### H2: chart isolation and device objects (high)

- **Files:** `docker/helm/capybara/templates/isolation/` and `templates/devices/`.
- **Tests:**
  - Rendered VAPs run against shared fixture pods: K2's and DK1's builder outputs are admitted, and
    every spec fixture violation is denied.
  - The Roles hold exactly the verbs of spec §5.1 and §7.6.
  - The NetworkPolicies match §5.7 and §7.4.

### DK2: the plugin (high, plugins repo)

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

### E3b: qualify the shared runsc placement without AppArmor (high, before E4)

Follow the [pairing amendment](../specs/2026-12-12-device-engine-pairing-design.md#2026-12-22-amendment-for-apparmor-on-a-shared-runsc-engine).
The device owner covers `device-engine-guard/guard.ts`, the answer parser,
pairing enrollment and routes in `device-engine-pairing/`, `infra/cli/device-engine.ts`,
the CLI commands, tests and deployment documentation.
Review the design independently before implementation. Change both the device
guard and kernel decision, CLI diagnostics and deployment documentation. Keep
the measured fact and wire format. Use independent code review before E4.

- Test with and without AppArmor across the entire placement table. Exercise real
  guard and kernel decisions, including missing, malformed and contradictory facts,
  stale peer results, wrong runtime settings, missing seccomp or cgroups, SELinux
  labels and old stop records. Refused attestations must authorize no work.
- With otherwise valid shared proof, reject missing or non-boolean AppArmor fields.
  Test manual first enrollment and replacement, including a changed measurement
  after confirmation. Failed checks must leave both the row and generation intact.
- Check E4 on dedicated Ubuntu and Alibaba Cloud Linux 4 test hosts. Record
  at least one real successful pairing with `apparmor: false`. Record measured facts,
  inspect all three runtime placements and verify rejection
  of mixed runtimes. Verify the legacy layout on an AppArmor host. Retain the
  E5 gate until both hosts pass. A missing host or unsupported kernel is a gap.

### E4 shared Engine acceptance

The platform owner and coordinator record each gate separately on both assigned hosts.
Use the [installation and rollback design](../../deploy/shared-runsc-state.md). Record
revision, distribution, Engine build, API, snapshotter, kernel, runtime build, exact args,
image IDs and sanitized effective mounts. A blocked gate remains open.

1. **Repeat E4a** on both hosts against the final runtime configuration. Record start
   and each synthetic exchange separately. Recheck host and guard socket identities.
2. **Deployment isolation.** Run two projects concurrently on the same Engine. Interleave
   live lanes, terminal lists, cross-owner cleanup, restarts and recovery. Confirm each
   sees, charges and deletes only its own generation. Keep one project's live and terminal
   fixtures intact while restarting and sweeping the other. Repeat with roles reversed.
   Exercise stale headers, reused names, ID substitution and changed terminal state.
3. **Real lanes.** After reviewed implementation, exercise the actual proxy, guard, entry
   and authenticated RPC with and without a database. Require a real lane-scoped PG query
   through the multiplexer, refusal of wrong-lane credentials and verified teardown.
   Run model, channel, object-store, connector, web-fetch and policy conformance, resource
   and network isolation checks, revocation, cold starts and steady latency under load.
4. **Missing host source.** On a disposable stopped fixture omit each mandatory bind
   source in turn. Verify Docker rejects that container before its process starts, no
   directory appears and other running replicas remain available. Restore the verified
   source and confirm restart.
5. **Running role and recovery.** With all mounts present inject a role-local evidence
   mismatch in an already running replica without remounting anything. Verify no isolation
   writes or sweeps on it, continued unrelated jobs on it and isolation on healthy replicas.
   Exercise interrupted recovery, restart guard, daemon and replicas and scale 1 → 3 → 1.
   Verify mapped UID and GID evidence, directory traversal, producer ownership and modes.
   Test overlapping archives, retained vaults, interrupted extraction, byte and inode
   exhaustion independently, full-disk restart and verified recovery. Exercise automatic
   restart with unchanged mounts. Rehearse offline cutover and rollback.
6. **Pairing.** Repeat E3b with both live guards, device and egress on runsc, mixed-runtime
   refusal and the dedicated userns comparison on an AppArmor host. Require all applicable
   results before E5. Neither guard readiness nor successful create substitutes for start.

### E5: remove the dedicated userns Engine (normal, after E4)

- **Removes:**
  - the userns and rootless checks;
  - the dedicated-Engine phases and second-socket handling in `docker/isolation-host/setup.sh`;
  - the `CAPYBARA_EXTENSION_ENGINE_SOCKET*` variables;
  - the README sections on the dedicated Engine.
- **Stays:** the guard and its state checks.
- **Tests:** the `setup.sh` precheck tests are updated; the doctor command no longer reports userns.

## Acceptance (from spec §10)

- **E4a and E4:** an Alibaba Cloud Linux 4 test host and an Ubuntu host from the maintainer. Only the E4 team
  may use the explicitly reassigned load1 and load3 hosts. The coordinator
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
