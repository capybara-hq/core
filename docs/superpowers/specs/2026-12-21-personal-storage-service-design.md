# Personal mode with an isolated storage service

This amends [Runtime and Deployment §6](2026-12-21-kubernetes-isolation-backend-design.md)
and keeps the [required-store rules](2026-12-18-object-store-isolation-recovery-design.md).
The maintainer chose a separate restricted container for storage. General extension isolation
remains off on a laptop. The [plan](../plans/2026-12-21-personal-storage-service.md) gates #2484.

## Failure and scope

On macOS arm64, the rc.242 personal project completed database setup, bucket creation and
bootstrap. All three serving roles then refused to open because the required object-store-s3
revision could not run isolated. A successful init or rendered Compose file cannot prove
that the platform can serve a request.

Only the official required storage revision gets this execution path. It runs in an isolated
lane with its own grant. A personal deployment still requires explicit full-access approvals
for untrusted extensions, per revision and realm. The laptop is a separate opt-in device.
Neither general sandbox support nor Docker devices are enabled by the storage service.
The server and Kubernetes paths keep their existing admission rules. A failed supervisor,
missing store or revoked grant cannot turn personal mode on.

## 1. Placement and review

- Add a platform-only, restart-only boolean `extensionHost.personalStorage`, default false.
  Personal Compose sets it explicitly for init, API, worker and gateway. Reject simultaneous
  general isolation, auto-approval or ambiguous serving roles. CLI review may compute placement
  without starting the service. CLI bootstrap retains its existing deferred file imports.
- Resolve placement through one shared function used by offline release review, bootstrap,
  admin review, the start gate, election, installation, convergence and recovery. Require the
  built-in manifest's required npm pin, verified archive integrity, installed package digest,
  entry and reviewed file set, and the matching isolated object-store@1 contract. Only an
  installation from that pin qualifies. A same-name upload, extra manifest, config extension,
  previous pin, second provider or additional extension point cannot use this channel.
- General host status stays `not_configured`. Only the qualifying revision is reviewed and
  granted as isolated. Bind the personal placement and release pin to the revision and batch
  review hashes. Generate a distinct `personal_storage` preseed. Never authorize the batch with
  the existing `available` or `not_configured` hash. Changing profiles requires a new matching
  review. An unhealthy service never changes what the operator was asked to approve.
- In one PostgreSQL transaction before opening, serialize on the deployment profile row,
  verify the reviewed mode and pin, and register the replica incarnation with a lease and
  profile generation. Use database time. Concurrent first writers must agree or fail closed.
  Mode or pin changes require a matching new review, drained leases and a generation bump.
  Check generation and lease at admission, renew under the same fence before expiry and
  cancel in-flight work on loss, expiry or an unverifiable generation. A paused process must
  revalidate before resuming. Bound local authority by both lease expiry and the five-second
  freshness limit. Use the existing replica presence only for display. Never infer agreement
  from missing Redis records. Require a coordinated cold switch from older binaries.
- Report a separate verified personal storage state on the existing isolation status and review
  responses. Only report ready after profile, placement, grant and real readiness agree.
  Missing evidence or loss of readiness must clear that indication.
- Keep the unconditional in-process store refusal, the single-provider election, the
  `StorageReadiness` gate and the real backend probe. Do not import the module in the kernel
  or CLI, use fixture trust, or skip login verification. A clean personal installation uses the
  scoped preseed once. A mismatched existing grant is never silently widened.

## 2. What runs where

| Component | Responsibility | Access |
| --- | --- | --- |
| Kernel role | Authorize, scope, validate and execute storage steps through the existing broker | Its own database login, S3 secret files, approved private object-store endpoint |
| Restricted storage service | Run the pinned provider's control or deployment lane and return bounded RPC decisions | Read-only release files and one role-specific Unix socket directory |
| SeaweedFS and its S3 gateway | Persist bytes and enforce signed upload constraints | Existing private Compose networks and data volume |
| Web | Proxy existing browser upload and download routes | Existing web origin on 127.0.0.1:3080 only |

Keep `StorageBinding`, the object-store codec, `S3Transport`, network policy, key prefixes,
streaming, multipart cancellation, presign limits and file rendering controls in the kernel.
The provider receives only its existing brokered view. Never send passwords, raw credential
fields, master keys, signed URLs, DB leases or arbitrary storage requests to the service.
Only the kernel calls S3. The service cannot choose a destination, object key, next page,
tenant, operation result or upload policy.

The required store uses deployment scope and needs no database attachment. The kernel still
runs `verifyDatabase` for its dedicated login and same-database/schema checks. Use the
bundled PG17 Unix socket with the E1 SCRAM-first HBA rules for fresh and existing volumes.
Only the kernel roles mount that socket read-only. Keep the socket away from the service.
Prove passwordless superuser refusal and correct login before opening. No plaintext network
exception, test seam or weakening of database checks.

## 3. Static placement in Compose

One service image serves all roles. Compose provisions a private control slot and a private
standard slot for each of API, worker and gateway. Each slot is a separate container and
accepts one active lane. Control covers registration and supported setup checks. Standard
covers the warm deployment lane and brokered calls. No org, PG, streaming-class or arbitrary
package launches. One pair per replica avoids a shared singleton and keeps registration from
starving a live deployment lane. Personal Compose has one replica of each role. Scaling a role
onto another replica's sockets is refused. Multi-replica tests use separate pairs.

- Build a minimal image from the isolated runtime and the verified release archive. Verify
  the pin before unpacking with the existing safe package rules. Build without package scripts.
  Include the reviewed tree, SDK, child and supervisor only. Bind release, platform image digest
  and tree identity in the release metadata. Publish amd64 and arm64 with the existing release
  workflow. Generate a signed release manifest after building the images, keyed by release
  and architecture. Verify it against the pinned release identity before creating local state.
  Compose resolves an immutable image digest from that release, never a floating tag.
- Use `network_mode: none`, no ports, no external interfaces, private PID namespace, read-only
  root and package tree, no privilege escalation, built-in seccomp, all capabilities dropped,
  non-root UID, no Docker socket, host bind, DB socket, bucket, secret or writable package
  volume. No writable worker filesystem, including shared memory or temporary paths. Enforce
  the existing class CPU, memory, swap, PID and file limits. Verify observed settings before
  loading code. Refuse any unverified mandatory check.
- Each slot mounts a different fresh, labelled IPC volume read-only. Its kernel role alone
  mounts the writable side. A one-shot initializer creates private 0700 directories for
  UID 10001 before startup. No secrets or executable files live there. The launcher verifies
  the fully rendered Compose model and the actual image IDs, mounts, network and privileges
  before admitting the roles. Use a staged startup with no provider execution until checks
  pass. Recheck on resume and replacement. Never give Docker API access to a container.
- This is a fixed, trusted release component inside the local Docker Desktop VM. The isolation
  boundary separates provider code from kernel memory, credentials and network authority.
  It shares the VM kernel. It provides no gVisor guarantee and never qualifies the laptop
  for untrusted isolated extensions. An operator with Docker control or a full-access
  extension already controls the trial. Explain that distinction in the setup and review UI.

## 4. Transport and lifetime

Use the lane start seam introduced by B1. Extract the narrow start and capacity interface
from SandboxBackend for the lane consumer. Retain the engine and Kubernetes kind union.
Define close for this adapter as verified worker retirement, with retryable debt on failure. A storage-only adapter implements the sandbox
lifecycle for this fixed provider. General backend selection remains unchanged. No arbitrary
start API, HTTP endpoint, Docker daemon access or Kubernetes dependency.

1. The kernel binds a 0600 Unix socket in each private directory. Verify owner, directory and
   socket type, refuse symlinks, and never unlink another live listener. Hold an exclusive
   per-slot owner lock for the role incarnation. Compose membership and filesystem permissions
   establish the local peer boundary. A handshake alone cannot attest a Docker image.
2. A trusted PID 1 connects before importing any plugin. Use a versioned, length-bounded hello
   with deployment, role, slot, release tree digest and fresh boot nonce. The kernel binds a
   fresh challenge to its session, lane nonce and exact grant generation. Reject unexpected
   or replayed fields, wrong peer, duplicate channels or a second start. Limit handshake to
   16 KiB and five seconds once connected. Bound idle registration, pending connections and
   retries by the launch deadline. Never log payloads or credentials.
3. The supervisor starts one fresh worker only on an admitted start. Use private pipes for
   the worker and the existing isolated RPC credential and child-session protocol. The
   supervisor retains the control transport. Separate bounded diagnostics from RPC.
   Compare initialization nonce, manifest, schema, entry and registered callbacks as today.
   Prohibit worker access to the supervisor transport, peer slots and descendants. The
   implementation must demonstrate that separation under the actual runtime before release.
4. Keep a trusted, non-dumpable PID 1 for the lifetime of the slot. It never imports provider
   code. Give each generation a fresh process with only the three intended pipes and a clean
   environment. Before loading provider code, enforce a Linux syscall allowlist with no new
   privileges and file access limited to immutable runtime inputs and intended pipes.
   Permit runtime threads only. Deny process creation, execution, socket access, cross-process
   signals, tracing and access to supervisor descriptors. Block writable shared state across
   generations. Fail before import if any control cannot be installed or verified.
5. On cancellation, revocation, malformed frames, link loss, deadline, worker exit or shutdown,
   fence calls and abort broker operations immediately. PID 1 kills and reaps the worker,
   closes its pipes and discards all buffers. Only a successful wait for that exact process
   plus an empty slot permits a retirement acknowledgement bound to the session and lane.
   Never replay a request or reconnect a worker. EOF alone keeps capacity charged. On kernel
   reconnect reconcile outstanding debt with the same supervisor's last retirement before
   reuse. If PID 1 dies or retirement cannot be proven, keep readiness closed and require the
   launcher to verify the old container stopped and was removed, recreate the slot with a
   fresh IPC volume and restart the affected role. Disable automatic slot replacement.
   Stop roles before services. No Docker access inside the deployment.
6. Keep the current five-second grant freshness bound, revocation cancellation, prewarm and
   deployment readiness listing, per-generation health and operation budgets. Refuse extra
   capacity explicitly. A cold control slot can wait only within the existing deadline.
   Each new worker, config identity or grant generation must pass the applicable checks again.
   A storage failure blocks readiness and dependencies. Another healthy replica stays usable.

## 5. Evidence and release gates

A local feasibility test on Docker Desktop for macOS arm64 passed a Unix socket round trip
between two non-root, network-disabled containers using a read-only client volume. File creation
on that volume failed, effective capabilities were empty and the client saw only loopback.
This establishes the transport primitive only. The earlier rc.242 startup failure remains the
negative control. Eight rapid container starts under Docker restart policy produced a final
6.48 s gap, exceeding the 2 s registration wait. A persistent PID 1 started, killed and reaped
eight trivial Node workers in 238 ms total. Neither timing is a provider benchmark.

Before release, prove worker separation, cleanup evidence, watchdog behaviour, cold registration
and restart timing, actual resource ceilings and brokered provider execution on official images.
A failed proof blocks delivery. Do not substitute weaker checks or grant additional privileges.
Run the complete [acceptance plan](../plans/2026-12-21-personal-storage-service.md).
The launcher must reject missing service metadata before creating state. Keep #2484 in draft
until a matching build can pass the real trial.

## AGENTS.md rules touched

- Extensions and grants remain revision-bound, isolated storage never falls back to in-process.
- The kernel owns prefixes and network authority. The object store enforces upload size.
- Multi-replica authority is durable. Local sockets and counters end with their owning replica.
- Config is platform-only and non-hot. Secrets use private files. No Docker socket exposure.
- Any replica presence schema change requires a new immutable migration and matching tests.
- UI changes require design components, English and Chinese translations and workflow baselines.
- Unit and container test lists, failing check fixtures, changesets and release pins ship together.
- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
