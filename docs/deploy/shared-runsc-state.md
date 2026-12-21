# Shared runsc state on one Linux host

**Design for review, 2026-12-22.** The maintainer approved one administrator provisioning
step for the opt-in shared Engine. The overlay at `8fee18f9a` still uses a named state volume.
These are requirements for its replacement. Do not roll it out until independent review,
[E4a feasibility](../superpowers/plans/2026-12-21-kubernetes-isolation.md#e4a-runtime-feasibility-before-e1),
implementation and [E4 acceptance](../superpowers/plans/2026-12-21-kubernetes-isolation.md#e4-shared-engine-acceptance)
are complete. The [dedicated userns deployment](README.md#host-preflight) stays the default.

## Install the complete runtime

For the E4 x86_64 qualification build `release-20261221.0`, obtain the official
`gvisor.tar.zstd` and matching `gvisor.tar.zstd.sha512` for that exact release and
architecture. Follow the [gVisor installation instructions](https://gvisor.dev/docs/user_guide/install/).
Verify the archive with `sha512sum -c gvisor.tar.zstd.sha512` before extraction.
Record the release and archive digest. Compare installed executable hashes with a clean
extraction of that verified archive. Refuse missing, mixed-version or modified helpers.

Preserve the archive's executable modes and layout. Install the complete `gvisor-bin/`
directory next to the real `runsc` executable. Check at least `gvisor_sentry`,
`gvisor-sentry-prewarmer` and `gvisor-proc-umounter` there. Retain `runsc-fd-parking`
at its packaged location for startup and cleanup. In the Docker daemon's mount namespace,
resolve the registered executable and its siblings, verify the same hashes, directory
traversal, executable access and absence of blocking mount flags. Keep Docker path mode
with exactly `["--oci-seccomp"]`. No switch to the bundled shim is required.

A standalone copy can pass version and features checks while failing
[Sentry startup](https://github.com/google/gvisor/blob/release-20261221.0/runsc/sandbox/sandbox.go).
Require an actual constrained start, socket exchanges and teardown under E4a. Record
helper resolution failures separately from the daemon status. A 400 alone cannot identify
the cause.

## Provision once

1. Use the existing trusted Linux administrator and local Compose Engine. Check its socket,
   ID, canonical DockerRootDir, runtime and [pairing](README.md#apparmor-and-shared-runsc).
   Reject a remote context or ambiguous daemon. Keep exactly `--oci-seccomp`, builtin seccomp,
   cgroup v2 controls and the SELinux labelling refusal. Leave host protections enabled.
   Do not install another daemon, change the dedicated installer or grant new Docker access.
2. Allocate a short, deployment-specific absolute path under a protected parent, for example
   `/srv/capyiso-r/state` (R below). Use one guard and one state tree for the deployment,
   including all its serving replicas. Never share it across projects or Engines. A second
   project needs an independently provisioned tree and capacity. No host-wide exclusivity
   is assumed. Use a bounded local filesystem or enforced byte and inode quotas. Keep both
   the tree and its backing storage outside Docker data roots. Do not place the upstream
   PostgreSQL socket, database files, device state, keys or probe socket in R.
3. In the daemon's host namespace verify canonical absolute paths component by component.
   Reject symlinks, overlapping roots in either direction, bind aliases, nested mounts,
   unexpected ACLs, untrusted writers and mountpoints hiding other state. Check the mount
   table and filesystem identity as well as path strings. Require root-owned ancestors
   protected from replacement. Make the private parent accessible only to root (0700).
   If separately mounted, leave its underlying directory empty and order it before Docker
   restarts the consumers. A missing mount must leave no usable source.
4. Create the following directories on one mount. Verify mapped numeric IDs, exact modes, empty
   initial contents and quota coverage including both writing UIDs. Never repair an unknown
   tree with recursive ownership changes. Verify container-side traversal of the targets
   without mounting the host parent into any container.

| Directory | UID:GID | Mode | Writable view |
| --- | --- | --- | --- |
| R | 10002:10002 | 0755 | Extension guard |
| R/binds | 10002:10002 | 0755 | Extension guard through R |
| R/stage | 10002:10001 | 2770 | Guard through R and API, worker and gateway through stage only |

5. Produce the installation record below. Render the overlay from the protected installation
   settings. Require identical source and target paths for the guard's R and each role's
   R/stage. Set the guard state directory to R and the kernel socket directory to R/stage.
   Require private binds with `rprivate` and `create_host_path: false`. Reject conflicting
   overlays, path overrides, extra mounts and the old state volume setting. Remove state
   access from the volume initializer. Preserve its pairing key and probe duties.
6. Check the effective mounts and identities before enabling admission. Verify both guards,
   the sandbox image and the E4 acceptance probes. Keep isolation unavailable on failure.
   Repeat validation automatically on restart. Reprovision only for an intentional change
   of installation identity, storage or capacity after draining.

## Failure before and after process start

If a mandatory host source (R, stage or the manifest) is absent, Docker refuses to start
the affected container with `create_host_path: false`. No role code can run in that
container, including unrelated jobs. Do not create a replacement source, bypass the bind
or report a running but degraded replica. Preserve work on unaffected running replicas.
Restore and revalidate the provisioned source before restart.

When a role **has started** and its own evidence check fails, block only that replica's
isolation work before staging or cleanup. Keep unrelated jobs and role traffic available.
Test these two cases separately. A guard-wide failure still denies isolation for its tree.

## Identity mapping preflight

The table gives identities as seen inside the containers. Before creating the tree resolve
each participating service's effective numeric UID, GID, supplementary groups, user namespace
and mount ID mapping to host IDs. Use the approved images and effective Compose settings.
Cross-check kernel UID and GID maps, mount information and host and container stat results
on a disposable fixture with the same mapping. Never infer identity from matching names,
daemon defaults or equal numeric IDs in different namespaces.

Require one unambiguous mapping for guard ownership, shared group 10001 and each producer's
socket ownership as observed by the guard. Verify every target ancestor is traversable by
its intended process, the setgid group survives creation and exact modes survive the actual
umask. Test create, listen, rename, stat and removal through the respective views. Prove a
role cannot traverse binds, replace stage or modify the manifest. Verify the mapped sandbox
can read the package and use only its two intended endpoints when PG is enabled. Repeat
mapping checks on service recreation or identity changes before enabling isolation.
Missing or conflicting evidence refuses isolation. Do not grant capabilities, broaden
permissions or silently exclude a previously supported mapping. Report any such support
impact for a separate decision. The dedicated userns layout retains its own checks.

## Installation evidence and restart order

The existing administrator records the deployment and Engine IDs, canonical root and
DockerRootDir, filesystem identity, inode numbers for R, binds and stage, expected ownership
and modes, quota limits and recovery reserves. Generate a unique installation generation.
Keep the expected generation and path in protected deployment configuration outside the state
filesystem. Write a root-owned, non-writable regular manifest **beside** R on its filesystem
under the protected parent (root:root, 0444). Bind only this file read-only into the guard
and serving roles at a fixed location. Never expose it to a sandbox. It contains no credentials. No worker
can write it through stage. Reject missing, malformed, mutable or mismatched evidence. An
installation record identifies the provisioned tree. It never authorizes an operation by itself.

- At each start verify the actual mount table, access, target, mount root within the
  filesystem and absence of shadow mounts. Check the manifest against protected settings.
  Compare the current device of each visible directory to the manifest's device and its
  inode to the recorded inode. Linux device numbers can change on reboot. Compare mount IDs
  only within one namespace. The guard requires one mount for R and both children. Each
  role checks its own stage view independently. Keep the host source and filesystem UUID
  checks in provisioning and deployment preflight. A guest realpath cannot attest either.
- Before `startupInventory` and `EngineVaults.recover`, the guard must also match the
  live Engine ID and root through its existing connection. Validate inventory ownership,
  exact sandbox mount sources and runtime before destructive reconciliation. Block ambiguous
  entries. Match generation against guard-owned vault metadata and fixed sandbox labels.
  Never sweep another generation's state. Only then allow the guard to advertise
  readiness for isolation. Preserve independent device pairing checks. Gate each role's
  isolation scratch cleanup, staging and lane work on local validation and a fresh matching
  guard response under the [E1c contract](shared-runsc-contract.md). Do not gate general
  readiness, unrelated job claims or other replicas on one role's failure.
- Pin the validated view for the process lifetime. Recheck before sweep, removal, staging,
  create and start, including queued work and failure cleanup. On identity loss stop admission
  and mutations for the affected isolation scope, preserve uncertain artifacts and require
  verified recovery. A role-local failure blocks only that replica's isolation work.
  A failed guard identity blocks isolation for its own tree. Keep unrelated API, worker
  and gateway work running. Never reroute a failed lane to full access. Revalidate on
  guard, daemon or role restart. New replicas must pass the same checks and obtain a storage
  reservation before staging. Drain retiring replicas and retain charges until cleanup is verified.
- The existing administrator controls Docker and mounts. For a planned remount, restore or
  source change, drain and stop all consumers of this tree first. Keep them stopped
  throughout maintenance and retain automatic restart for normal operation.
  Revalidate the host layout and issue a new generation before recreating consumers. Never
  mix generations. An unexpected mount change requires fencing affected isolation and verifying
  the host before recovery. Do not replace a manifest in place under running file binds.

**Maintainer ruling, 2026-12-22.** The trusted administrator guarantees stable mounts
during operation and stops all affected consumers before any change. Keep automatic restart
with fresh guard checks at startup and before operations. The maintainer accepts the residual
risk that containers cannot continuously detect privileged host remounts. Private binds
can retain an old view, including the evidence file. No resident host service is added.

## Lane mounts and Unix sockets

Use the existing v1.44 fixed bind request. Derive every source under the verified vault from
the validated owner, lane and digest. Require exactly the extracted package directory at
`/app/extension`, one RPC socket and optionally one PG lane socket at the targets below.
Each bind is read-only, nonrecursive and `rprivate`. Check the request and inspect result
before start. Reject extra sources, parent directories, whole volumes, copy-up, shared or
slave propagation and any broader write access. Keep the root filesystem read-only.

The producer listens before publication. The synced grant fixes the exclusive private
RPC directory name. Follow the [scratch and durability rules](shared-runsc-contract.md#rpc-scratch-ownership)
for publication and cleanup. No shared scratch sweep uses age. PG listens directly on
the staged lane path. The guard renames both
through its single R mount. Capture each staged socket's device, inode, single link, producer
UID and mode 0666. Verify the same identity after rename and before create and start. Pin
protected directory and package identities too. Refuse replacements, links and cross-mount
rename failures. Never copy or recreate a listener. Preserve RPC authentication and PG lease
checks. Matching an inode after capture cannot authenticate its producer.

Use final UTF-8 byte lengths, including separators. Linux pathname sockets allow 107 bytes
plus a terminating NUL. Reject embedded NUL, truncation, noncanonical paths and any stricter
application limit violation before startup and before use.

| Operation | Path pattern | Bytes |
| --- | --- | --- |
| RPC listen | R/stage/.rpc-tmp- followed by 32 reservation hex digits and /s | len(R) + 50 |
| RPC publication by rename | R/stage/.rpc- followed by 32 hex digits | len(R) + 44 |
| PG listen | R/stage/.pg- followed by UUID, dot and five port digits | len(R) + 53 |
| RPC connect | /run/extension-rpc.sock | 23 |
| PG connect | /run/extension-postgres/.s.PGSQL.65535 | 38 |

Limit R to 54 bytes even without PG. The example uses 20. Never derive R from a checkout
or Compose project name. Check upstream PG, Engine and peer socket addresses separately.
The longer vault sources are rename and mount paths. Check filesystem component and path
limits and verify actual runtime connects through the short targets.

## Capacity and exhaustion

Size bytes and inodes independently. For each resource require usable capacity of at least
`A × stage cost + V × retained cost + X × extraction cost + fixed overhead + recovery reserve`.
The legacy 4 GiB example gives no safe default. Exclude blocks unavailable to these UIDs.

- A counts all outstanding stage reservations across every role and replica,
  including orphan work. Include writes in progress, queued launches, prewarm, demand
  and retries awaiting cleanup. Each archive can reach 64 MiB plus scratch and socket entries.
  Staging precedes container admission but requires storage admission. A launch limit alone cannot bound A.
- V includes live, idle, draining and retained vaults, recent vaults awaiting a container,
  uncertain launches and pending deletions across owners and restarts.
- X includes simultaneous extractions plus interrupted temporary trees. Charge archive and
  extraction together. Transfer a renamed tree from X to V once after verified directory sync. Each tree can hold 96 MiB
  of payload plus per-file block rounding, directory blocks, class file, sockets and metadata.
  Count implicit parent directories as well as the 5,000 permitted tar entries.

Apply the [write-ahead reservation contract](shared-runsc-contract.md) before the first
socket, directory or archive write. Its independent review precedes both producers and
guard consumers. The resource budget limits concurrent work across all replicas. There is
no fixed replica count. Reconcile actual disk use and inventory before admission.

On low headroom, ENOSPC, EDQUOT or inode exhaustion pause new staging and extraction.
Preserve live lanes and allow verified cleanup. Reconcile owners, listeners, containers and
pending launches. Reclaim only proven abandoned artifacts under the E1c ownership and sync rules. Never
release capacity on timeout alone. If identity is uncertain or cleanup cannot progress,
fence the affected isolation tree and recover offline. Repeat preflight after resizing. Resume only when both
budgets cover reserves and new work, inventory agrees and a bounded allocation and removal
probe succeeds.

## Cutover and rollback

Drain the old stack, let its verified guard clean up and confirm no live lanes or pending
launches. Stop consumers. Record versions, configuration, Engine identity and old volume name.
Retain the old volume offline. Start with an empty provisioned tree and re-stage verified
packages. Never migrate sockets, vaults or reservations. Leave PG data, pairing keys and
device volumes untouched. If drain or ownership is uncertain, halt the cutover.

On failure stop admission, drain and stop the new stack, retain evidence and restore only a
previously qualified matching layout with its own state and pairing. The old volume layout
reproduces the create failure on affected Engines. Without a qualified rollback keep isolation
unavailable. Never switch runtime automatically, grant full access or purge state.
