# Per-lane Unix socket transport

Wave 2.2b of the [extension permission model plan](2026-12-04-extension-permission-model.md)
implements items 1 and 6 in [Isolation capacity design §6](../specs/2026-12-04-isolation-capacity-design.md).
This note records the implementation choices for approval before any code changes. Refs #1519.

## Socket placement and ownership

- The kernel opens one Unix stream listener per lane before it requests a container. It creates the
  inode under a kernel-owned `0700` scratch directory in the existing isolation stage, with a short
  pathname that fits the Unix socket limit. The kernel publishes the inode with an atomic rename to
  a short flat stage name derived from the Engine owner identity and sandbox UUID. The guard derives
  the exact same name from the authenticated owner header and the validated create name. The create
  request carries no caller-selected source path, target path, or mount options.
- The deployment's shared stage parent currently has mode `2770` and its writers are the serving
  kernels and dedicated guard. Only the kernel writes inside its scratch directory. The publication
  entry uses the shared parent briefly so the guard can move it into the owner/lane vault and later
  remove it. The inode needs mode `0666` because the child runs under a remapped UID and GID.
  The API, worker and gateway containers see the staging directory only. The vault and the staging
  parent are outside the child mount namespace. Other replicas with access to the shared stage could
  open a connection during publication if they found its name, but only the credential delivered
  through the owner-checked attachment admits a peer. This distinction matters when reviewing the
  filesystem access requirement.
- The guard checks the derived stage entry and its relocated vault entry as real Unix socket inodes,
  with one link, the archive owner UID, and matching device/inode identity. It rechecks before create and start and adds the
  existing read-only, non-recursive, rprivate bind for that single inode at a fixed child path.
  Each sibling sandbox receives only its own inode. The existing guard owner boundary, PostgreSQL
  import rules, container security flags and PID 1 isolation checks keep their current behavior.

## Startup and lifetime

- The kernel generates 256 random bits per lane. Docker attach stdin and PID 1's existing worker
  pipe carry exactly those 32 bytes for startup. The child reads the fixed-length credential,
  connects to the fixed socket, and sends the credential once. The kernel's startup listener
  caps authentication at two concurrent candidates and eight total attempts. Each candidate gets
  500 ms and the kernel compares fixed-length buffers in constant time. A bad or incomplete
  credential closes that candidate. Eight failed attempts stop the listener and fail admission.
  The first valid candidate stops the listener and closes the
  remaining candidates. The peers erase their credential buffers once used. The credential stays out of
  logs, environment variables, command arguments, files and Engine requests.
- The child and kernel use the authenticated socket for all RPC. Attach continues to carry the
  startup handoff, mandatory self-check diagnostics on stderr and the exit signal. PID 1 keeps its
  current EOF/exit supervision. The guard requests no stdout stream from Docker.
- Cancellation, socket failure and attach exit converge on the existing lane teardown. The RPC peer
  rejects pending calls and aborts active handlers. Teardown closes the listening and connected
  sockets, removes unpublished paths, and uses the existing Engine removal confirmation and retry
  to release the vault. The guard's vault recovery handles inodes already moved into the vault after
  a crash. A kernel crash before publication or relocation can leave a dead stage inode. Cover
  these entries through the guard's existing age-gated stage recovery with narrowly validated names
  and types, without deleting a recent launch. This extends `engine-vaults.ts` if the current
  recovery has no existing hook for these entries.

## Frames and concurrency

- Keep the existing `RpcFrame` and `RpcByteChunk` representations. The 4-byte big-endian length
  prefix uses its high bit to mark a frame with a binary tail. A binary frame carries a 4-byte JSON
  metadata length, the UTF-8 RPC metadata, then raw bytes. A control frame carries the JSON body
  directly. The receiving peer reads the header once, including when the budget pauses input,
  and parses the metadata once. It hands the validated frame directly to dispatch. Existing
  limits remain 256 KiB for a control frame and 64 KiB for codec credit chunks.
- Reuse the RPC peer's request-ID correlation and pending-call map. Multiple unary requests can
  enter a lane before earlier replies return. Existing lane admission bounds unary calls by the
  class's unary slots and the RPC ceiling accounts for unary and stream slots together. There is
  no new queue or per-call transport round trip.

## Cutover and verification

- Ship the kernel, guard and immutable sandbox runtime from the same revision. Replace existing
  lanes when rolling to the new runtime. Pre-0.1.0 uses a direct cutover with no dual transport or
  stdio fallback. Rollback restores the previous matched images and recreates the lanes.
- Use the existing RPC and sandbox suites to check parity against the old duplex test transport,
  one header and metadata parse even under frame-budget pauses, out-of-order replies up to the
  lane limit and rejection over the bound. Cover teardown during pending calls, wrong credentials,
  bounded authentication, attach loss, exit, and removal of the listener and inode.
- Exercise the guard's fixed mount and ownership checks and run the real `isolation-load` CI
  profile. Run local verification with `CAPYBARA_TEST_WORKERS=3 pnpm verify --fast`.

## AGENTS.md rules touched

- Extension isolation and replica ownership. Kernel-to-child authority stays on an authenticated
  replica-local channel. Grant checks and the sandbox's process, database and network controls
  are unaffected by the change in transport.
- Test portfolio. Extend existing RPC, sandbox and guard suites to keep shared test-list ownership
  with task 2.2a.
