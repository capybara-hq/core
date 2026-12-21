# Shared runsc state on one Linux host

**Design for review, 2026-12-22.** The maintainer approved one administrator provisioning
step for the opt-in shared Engine. The overlay at `8fee18f9a` still uses a named state volume.
These are requirements for its replacement. Do not roll it out until independent review,
implementation and [E4 acceptance](../superpowers/plans/2026-12-21-kubernetes-isolation.md#e4-shared-engine-acceptance)
are complete. The [dedicated userns deployment](README.md#host-preflight) stays the default.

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
4. Create the following directories on one mount. Verify numeric IDs, exact modes, empty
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

## Installation evidence and restart order

The existing administrator records the deployment and Engine IDs, canonical root and
DockerRootDir, filesystem identity, inode numbers for R, binds and stage, expected ownership
and modes, quota limits and admitted replica budget. Generate a unique installation generation.
Keep the expected generation and path in protected deployment configuration outside the state
filesystem. Write a root-owned, non-writable regular manifest **beside** R on its filesystem
under the protected parent (root:root, 0444). Bind only this file read-only into the guard
and serving roles at a fixed location. Never expose it to a sandbox. It contains no credentials. No worker can
write it through stage. Reject missing, malformed, mutable or mismatched evidence. An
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
  readiness, serve its peer probe or accept launches. Gate role scratch cleanup, staging,
  isolation traffic and job consumption on that role's validation and current guard readiness
  for the same generation. After contract review, return only the generation as an extra
  field in the shared guard's projected `/info` response. Keep host paths private. A saved Compose success or old health result cannot satisfy this.
- Pin the validated view for the process lifetime. Recheck before sweep, removal, staging,
  create and start, including queued work and failure cleanup. On identity loss stop admission
  and mutations, preserve uncertain artifacts and require verified recovery. Revalidate on
  guard, daemon or role restart. New replicas must pass the same checks and fit the aggregate
  budget before staging. Drain retiring replicas and retain charges until cleanup is verified.
- The existing administrator controls Docker and mounts. For a planned remount, restore or
  source change, stop intake, drain, stop all consumers and prevent auto-restart first.
  Revalidate the host layout and issue a new generation before recreating consumers. Never
  mix generations. An unexpected mount change requires stopping the deployment and verifying
  the host before recovery. Do not replace a manifest in place under running file binds.

**Decision point for review.** A private bind can retain an old view after a privileged host
remount. Static evidence cannot prove continuous host identity or detect a concurrent root
replacement. The proposed design relies on the existing trusted administrator keeping the
host layout stable during operation, with offline changes and startup checks. If continuous
independent detection is required, defer qualification and seek approval for a host monitor
or a fresh host preflight on every restart with automatic restart disabled. Neither a new
resident service nor a restriction on restart or replica support is approved here.

## Lane mounts and Unix sockets

Use the existing v1.44 fixed bind request. Derive every source under the verified vault from
the validated owner, lane and digest. Require exactly the extracted package directory at
`/app/extension`, one RPC socket and optionally one PG lane socket at the targets below.
Each bind is read-only, nonrecursive and `rprivate`. Check the request and inspect result
before start. Reject extra sources, parent directories, whole volumes, copy-up, shared or
slave propagation and any broader write access. Keep the root filesystem read-only.

The producer listens before publication. RPC moves from a private temporary directory to
its published name. PG listens directly on the staged lane path. The guard renames both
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
| RPC listen | R/stage/.rpc-tmp-XXXXXX/s | len(R) + 24 |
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

- A includes the sum across roles of maximum replicas times outstanding archives per replica,
  plus bounded orphan work. Include writes in progress, queued launches, prewarm, demand
  and retries awaiting cleanup. Each archive can reach 64 MiB plus scratch and socket entries.
  Staging precedes guard admission. A launch limit alone cannot bound A.
- V includes live, idle, draining and retained vaults, recent vaults awaiting a container,
  uncertain launches and pending deletions across owners and restarts.
- X includes simultaneous extractions plus interrupted temporary trees. Charge archive and
  extraction together. Transfer a renamed tree from X to V once. Each tree can hold 96 MiB
  of payload plus per-file block rounding, directory blocks, class file, sockets and metadata.
  Count implicit parent directories as well as the 5,000 permitted tar entries.

Require enforceable producer bounds and an aggregate replica ceiling at deployment and
scale-up. Reconcile actual disk use and inventory before admission. Reserve headroom for
cleanup and a full next admission. Monitor both resources. If existing producer limits
cannot bound staging, block qualification pending review of a pre-stage reservation through
the existing guard or explicit deployment limits. Never silently reduce replica support.

On low headroom, ENOSPC, EDQUOT or inode exhaustion pause new staging and extraction.
Preserve live lanes and allow verified cleanup. Reconcile owners, listeners, containers and
pending launches. Reclaim only proven abandoned artifacts under existing grace rules. Never
release capacity on timeout alone. If identity is uncertain or cleanup cannot progress,
fence intake and recover offline. Repeat preflight after resizing. Resume only when both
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
