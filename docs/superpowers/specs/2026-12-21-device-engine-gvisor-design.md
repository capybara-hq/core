# Isolated Docker devices on hosts without AppArmor

Draft for [#2456](https://github.com/capybara-hq/core/issues/2456), part of #2312.
The [maintainer decision](https://github.com/capybara-hq/core/issues/2456#issuecomment-7904783130)
amends §§2.2–2.3 and S7 of the [Docker transport](2026-12-19-docker-production-transport-design.md).
Scope is the paired device Engine D. The isolation Engine I and its user namespace rules stay unchanged.

## Decision and evidence

Require gVisor for both the sandbox and its egress proxy. Remove the AppArmor prerequisite only
in paired mode. [runsc validates the OCI spec](https://github.com/google/gvisor/blob/55fa800150e1c2a54cd06935164f49b210ece63f/runsc/specutils/specutils.go#L183-L192)
by ignoring AppArmor and rejecting a nonempty SELinux process label. Ubuntu loses no effective
Docker AppArmor profile on these runsc containers. Leave host policy and Docker defaults there intact.

[Docker 26.1.3](https://github.com/moby/moby/blob/v26.1.3/daemon/oci_linux.go#L133-L147)
passes both labels to OCI. [Inspect](https://github.com/moby/moby/blob/v26.1.3/daemon/inspect.go#L176-L177)
reports Docker's assigned values even before a runtime has enforced anything. A labeled process
would fail at runtime startup. A mount label alone proves no process isolation. Require Docker
SELinux labeling **off on D** and verify both fields are empty. Never request a per-container exemption.

The [gVisor sandbox](https://gvisor.dev/docs/architecture_guide/security/) mediates guest system
calls. Keep [runsc's host syscall restrictions](https://gvisor.dev/docs/architecture_guide/intro/) and the
[pinned guest OCI seccomp profile](https://github.com/google/gvisor/blob/55fa800150e1c2a54cd06935164f49b210ece63f/runsc/config/flags.go#L127).
Require the explicit flag regardless of the installed release's default.
[Host SELinux](https://docs.redhat.com/en/documentation/red_hat_enterprise_linux/8/html/system_design_guide/using_selinux)
may remain enforcing. It mediates host processes such as dockerd, the shim, Sentry and Gofer
according to their actual domains and policy. Check process contexts and audit denials locally.
Do not assume confined domains, guest SELinux enforcement or
[container_t and private MCS separation](https://www.redhat.com/en/blog/generate-selinux-policies-containers-with-udica).
Host enforcing status alone neither admits nor disqualifies D.

## Admission and reporting

| Check | Paired (isolated) | Device-only |
| --- | --- | --- |
| Common | Engine ≥26.0.0, builtin seccomp, cgroup v2 | Same |
| Runtime | runsc with effective `--oci-seccomp`, distinct peer, Docker labeling off | Keep AppArmor for both runtimes and the existing runsc check when selected |
| AppArmor | Report availability only | Required |

- On each attest, use the guard's existing connection and peer proof. In `engine-identity.ts`
  parse the [security option list](https://github.com/moby/moby/blob/v26.1.3/daemon/info.go#L179-L206)
  strictly for paired mode. Require an explicit well-formed array with unambiguous option names.
  Reject duplicate keys, malformed entries and conflicting names. Only a valid list without
  `name=selinux` yields positive `selinuxLabelingOff: true`. This measures Docker's effective
  setting, never host mode. Require this new boolean in paired answers so absent or mistyped
  evidence fails closed. Keep `apparmor` and `userns` as real observations.
- In `guard.ts` use the configured probe socket to select paired rules. Refuse missing required
  facts before forwarding. In `attest-answer.ts` check mode against trusted placement and
  independently require all applicable facts, including `peerDistinct` and runsc even for a
  contradictory paired/runc request. Preserve source authentication, freshness, deployment and
  Engine binding, image pins and pull-before-use. Keep `reviewedDockerConfig` runsc-only for
  isolation. Deploy guard and kernel together, without a legacy fallback.
- `/info` proves registration and reported runtime arguments
  ([Moby](https://github.com/moby/moby/blob/v26.1.3/daemon/info_unix.go#L47-L65),
  [guard](../../../packages/kernel/src/sandbox/device-engine-guard/engine-identity.ts)).
  It does not hash the executable. The trusted operator pins and verifies the runtime distribution,
  path and arguments. A hostile daemon or host administrator is outside this proof.
- Show mode, peer result, seccomp, cgroup v2, runsc with OCI seccomp, userns, image readiness,
  Docker labeling in paired mode and AppArmor's role in `device-engine enroll` and `doctor isolation`.
  Replace the unconditional AppArmor warning. Distinguish `runsc_missing`, incompatible Docker
  labeling and missing facts with bounded reasons. Refusal writes no pairing record and leaves
  devices unavailable. Successful enrollment keeps the existing confirmation and record format.

## Container checks and storage

Keep the [create allowlist](../../../packages/kernel/src/sandbox/device-engine-guard/create-body.ts) and its
exact two security options, no-new-privileges and pinned seccomp. Reject any label option including
`label=disable`, `label=type:spc_t`, level and file overrides, AppArmor overrides, binds and
unexpected fields in either mode. Keep Docker metadata labels separate.

For paired creates, inspect the returned full ID before reporting success.
Buffer the bounded create response until this check passes. Require exact
`ProcessLabel === ""`, `MountLabel === ""`, runsc and the approved security options. Missing,
null, conflicting or nonempty labels refuse. Check both profiles again on inspect and before
start, restart, unpause and exec creation or start (including upgrade). Resolve exec IDs through
Engine exec inspect to the owning full ID. Use bounded strict reads on the same connection,
recheck freshness before forwarding by verified immutable ID and refuse on lookup failure or mismatch. Mirror the paired checks
in both [transport proofs](../../../packages/kernel/src/sandbox/provider-transports/docker.ts)
before reuse. Preserve authenticated stop, kill and removal for cleanup. Never retry with runc.

Keep per-device named volumes for workspace, state and skills (both skills targets). The
supervisor ships in the pinned image under `/opt/cap`. There is no agent bind. Add no relabel
flags. [Docker's z and Z](https://docs.docker.com/engine/storage/bind-mounts/#configure-the-selinux-label)
change shared or private host content labels. [Local named volumes default to shared mode](https://github.com/moby/moby/blob/v26.1.3/daemon/volumes_unix.go#L134-L141).
Claim no private MCS guarantee. Keep the guard's socket mount unchanged. Never relabel docker.sock.

## Operator rollout after implementation and live qualification

The reported Anolis 8.10 host (4.18, Docker 26.1.3, cgroup v2, seccomp and cgroupns only)
lacks runsc. Confirm builtin seccomp and the actual runtime on a matching test host first.

1. Keep host SELinux policy. If Docker already advertises SELinux, refuse this Engine. Use a
   separately provisioned suitable D. Do not disable labeling for co-located services. Changing
   `selinux-enabled` requires a dockerd restart and is outside this rollout.
   [Live restore](https://docs.docker.com/engine/daemon/live-restore/) cannot guarantee continuity
   across daemon option changes.
2. [Install and verify](https://gvisor.dev/docs/user_guide/install/) a reviewed release of
   `runsc`, `containerd-shim-runsc-v1` and its companion files. Merge this entry into
   `/etc/docker/daemon.json`, preserving other runtimes and the default.

   ```json
   { "runtimes": { "runsc": { "path": "/usr/local/bin/runsc", "runtimeArgs": ["--oci-seccomp"] } } }
   ```

   Docker's [path registration](https://docs.docker.com/reference/cli/dockerd/#configure-the-container-runtime)
   uses the runc shim. Installing the gVisor shim alone does not supply the required arguments.
3. Validate with `dockerd --validate --config-file=/etc/docker/daemon.json`, then
   `systemctl reload docker` on a unit supporting [SIGHUP reload of runtimes](https://docs.docker.com/reference/cli/dockerd/#configuration-reload-behavior).
   No daemon restart. Check logs, `docker info --format '{{json .Runtimes}} {{json .SecurityOptions}}'`
   and co-located service health. Stop on mismatch. Restore the previous runtime configuration
   and reload only after draining any new devices.
4. Set `CAPYBARA_DEVICE_DOCKER_RUNTIME=runsc`, deploy the paired stack and follow the
   [doctor and enrollment procedure](../../deploy/README.md#conversation-sandboxes) inside the API
   container. Confirm measured facts before accepting enrollment.

## Verification gates

First prove red with guard, strict answer, route, enrollment, doctor and transport tests.
Accept paired without AppArmor only with all other proofs. Exercise missing or malformed evidence,
Docker labeling on, ineffective runsc flags, paired runc, peer mismatch, missing seccomp or cgroup v2,
device-only without AppArmor, label overrides and dirty inspect fields on both containers.
Assert no disallowed forward, including exec upgrade, and no enrollment on refusal.

Before rollout run the paired suite on a real enforcing RHEL-family host matching the target.
Record kernel, policy, Docker and runsc versions, verify reload preserves other services, enroll,
inspect both containers, confirm gVisor execution, seccomp denial, workspace persistence after
recreation, skills access, agent exec, cancellation and egress restrictions. Check AVCs and run
a negative labeled-Engine case on a disposable daemon. Repeat the Ubuntu paired and device-only
regressions. A mock or successful enrollment alone cannot qualify the host.

## AGENTS.md rules touched

Keep provider binding, owner and org scope, per-call write and network rules, command review,
abort cleanup and private socket proxy. Fail closed across replicas using live Engine evidence.
No new process-local authority. No deployment, code or migration in this draft.

- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
