# Personal storage slot v1

Build `docker/kernel.Dockerfile --target personal-store`. Run `/slot` directly as
PID 1, UID and GID 10001, with three arguments in order, deployment
(`[A-Za-z0-9_-]{1,64}`), role (api, worker, gateway) and slot (control, standard).
Disable init, restart, network, capabilities and privilege gain. Use a private PID namespace and
IPC mode none, default seccomp, read-only root, CPU quota/period 5000/10000,
memory 201326592 bytes, effective swap 0, pids 32, nofile 128 and core 0 (both
limits). The only application mount is the slot's private volume read-only at
`/ipc` (0700, UID 10001). The role holds its exclusive owner lock on the writable
side at `/run/capybara/personal-store/<slot>` and binds `role` (0600, UID 10001)
only for launch, reconciliation or idle checks. Never remove another live listener.

Read `/app/identity.json` from the built image for the signed platform manifest.
It carries npm, version, integrity (SRI), sha256 (archive hex), entry (original
section.entry), sdkVersion and treeDigest. Bind these to the release and immutable
platform image digest outside the image. The tree digest is lowercase SHA256 hex
over UTF-8 JSON.stringify of all reviewedPackageFiles pairs sorted by relative
path using JS string comparison, without locale sorting or extra whitespace.
The release contains no externally mounted package or credential.

## Wire

See [frames.json](frames.json) for exact ASCII bytes. Single spaces, LF only,
no optional fields. The entire handshake has a 16 KiB ceiling and a single
five-second deadline from connect through the credential echo, further limited
by the role's launch budget.

```
PS1 HELLO deployment role slot treeDigest boot connection receipt
PS1 START boot connection challenge session lane generation
PS1 STARTED boot connection challenge session lane generation
```

Boot is fresh per PID 1, connection per dial, challenge per admission and session
per kernel incarnation (each 16 random bytes in lowercase hex). Lane is the
lowercase UUID v4 from child init. Generation is a 64-character lowercase hex
SHA256 binding the exact grant generation selected by the kernel. Treat all four
fields from challenge through generation as an indivisible debt identifier.
Check every field including the stable boot, refuse duplicate channels and
never replay START. The role charges before writing START. Only after STARTED
send the existing 32-byte credential, expect its echo, then use ordinary isolated
RPC frames directly. No further control lines. The worker receives only its
class and lane as arguments, stdin/stdout for RPC and separate capped stderr.

Idle control checks use a separate terminal exchange on a fresh connection.

```
PS1 HELLO deployment role control treeDigest boot connection receipt
PS1 PING boot connection challenge
PS1 PONG boot connection challenge
```

Only after exact HELLO validation against the last confirmed retirement, the role
sends a fresh random 16-byte lowercase hex challenge and half-closes its write side.
PID 1 requires EOF immediately after PING, echoes the exact tuple in PONG and
closes. The role requires the entire response and EOF on the same connection
within one second. Missing support, extra bytes, mismatches and timeout invalidate
readiness. Check every three seconds and expire evidence after five seconds.
This exchange never runs a worker, admits a lane, changes a receipt or retires debt.

Destroy the stream to cancel. EOF keeps the slot charged. PID 1 closes the pipes,
kills and waits for that exact child, verifies emptiness, and only then reports
the last retired tuple in the next HELLO (receipt is a single dash before first
retirement). Reconcile on a new connection with the same boot and exact receipt.
The role can close after reconciliation or admit a fresh lane. A missing or
unconfirmed retirement requires verified removal and launcher recovery. Never
restart a worker or retry a call. Discard all worker diagnostics and payloads.

## Verification

The native build runs the handshake and relay tests before compiling the
supervisor. To run them without Docker from this directory, use a temporary
directory and the host C compiler.

```sh
set -eu
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
cc -O2 -Wall -Werror test-slot.c -o "$tmp/test-slot"
node -p 'Object.values(require("./frames.json")).join("")' | "$tmp/test-slot"
cc -O2 -Wall -Werror test-relay.c -o "$tmp/test-relay"
"$tmp/test-relay"
```

From the repository root run
`pnpm exec vitest run packages/kernel/test/extensions/isolated-personal-store.test.ts`.
Core tests use synthetic files. Reserve official provider execution for release
acceptance. Verify both architectures, including the effective cgroup values.
On Docker Desktop the engine policy uses memory-swap 201326593 to preserve a
nonempty systemd setting that rounds down to zero swap pages. The service
requires memory.swap.max to read exactly zero.

For the native Linux lifecycle check, start Docker with BuildKit and run these
commands from the repository root with the frozen workspace dependencies installed.

```sh
pnpm --filter @capybara-hq/kernel build
node docker/personal-store/lifecycle.mjs
```

This substitutes a synthetic isolation-object-store package for the package
stage in a temporary build context. It uses the production supervisor, guard
and worker. The fixture signals import with one byte and can exit after a
successful registration. A disposable role checks that an invalid initialization
produces no marker. It checks each new HELLO against the previous admission,
including after role disconnect, worker exit and malformed RPC. The test also
checks the process count and rejects 10 MiB of swap. It runs control and standard
sequentially and removes its own containers, volumes and image.
