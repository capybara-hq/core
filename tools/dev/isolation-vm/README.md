# Isolated extension development host

Use a dedicated Ubuntu Server VM or development host. Supported targets are Ubuntu 24.04 LTS
(`noble`) and 26.04 LTS (`resolute`, including 26.04.1), on arm64 and amd64. On Apple Silicon,
choose the arm64 installer in Parallels. Use a private network for the VM. The source kernel
listens on TCP 18080 on the VM's interfaces.

The dev kernel needs this host: object storage runs only in the isolated tier, so a kernel
without `extensionHost.isolation` does not start
([docs/development.md](../../../docs/development.md#isolated-extension-host)).

CI checks Bash syntax, ShellCheck, the Compose configuration, and a digest pull through a
loopback registry. It runs the dry-run plan inside Ubuntu 24.04 and 26.04 containers on amd64
and arm64. CI also starts and restarts the dedicated Engine on Linux and validates the read-only
HAProxy container with Compose 5.8.1. The dry runs alone do not start daemons or create containers.
The end-to-end VM target is Ubuntu 26.04.1 arm64 in Parallels with Linux 7.0. To prepare a
production RHEL 8 or Anolis OS 8 host, use [docker/isolation-host](../../../docker/isolation-host/README.md).

## Set up the host

Run these commands from an existing core checkout as an ordinary user with sudo.

```bash
tools/dev/isolation-vm/setup.sh --dry-run
tools/dev/isolation-vm/setup.sh
```

On a fresh host, install `curl`, download the script from the revision you intend to run, then
pass a destination to `bash setup.sh --repo "$HOME/src/capybara-core"`. The script clones core
there if it does not exist. An existing checkout stays at its current revision unless you
pass `--update`, which runs `git pull --ff-only`. Stop the foreground kernel with Ctrl+C before
running setup again. Use `--prepare-only` to configure and migrate without starting the kernel.

The first invocation may add the current user to the Docker, dedicated Engine socket and staging
groups. Sign out and back in, then rerun the same command. Both Docker sockets confer substantial
host privileges. Use this setup for one operator on a dedicated dev host.

- The script reads Ubuntu's release and installs Docker from its matching apt suite. If the suite
  returns 404, it uses Ubuntu's `docker.io`, `docker-buildx` and `docker-compose-v2`. It
  preserves an existing Engine's package family and uses the checkout's pnpm version.
- `capybara-isolation-engine.service` runs the second, rootful Engine with `userns-remap`,
  dedicated storage and controller state, and a Unix socket at
  `/run/capybara-isolation-engine/socket/engine.sock` inside a dedicated `0750` subdirectory
  preserved across restarts (`RuntimeDirectoryPreserve=yes`). Its non-zero socket group lets the
  guard and test user reach it, and the guard mounts the subdirectory read-only so Engine restarts
  recover without restarting the guard. The service pre-creates `capyiso0` on `10.213.1.0/30`, separate from `docker0`
  and the CI isolation Engine's `cil0`. The dedicated Engine keeps iptables, IP forwarding and
  masquerading disabled, and the guard launches sandboxes with `--network none`. The default
  Engine runs the development services and Testcontainers. Setup verifies its bridge survives
  and that it can run an Alpine container before starting the build.
- The host gets the production [CPU weight layout](../../../docker/isolation-host/README.md#cpu-weights):
  `capybara.slice` (1000) with `capybara-kernel.slice` (400), `capybara-data.slice` (400) and
  `capybara-lanes.slice` (100) inside it. Sandboxes land in the lanes slice through the dedicated
  Engine's `cgroup-parent` (setup checks a sandbox's cgroup), PostgreSQL and Valkey in the data
  slice, the guard and HAProxy in the kernel slice. The foreground kernel runs as a transient
  `systemd-run` unit in the kernel slice, so stopping it with Ctrl+C works as before.
- The [host preflight](../../../docs/deploy/README.md#host-preflight) checks the daemons have
  different IDs and verifies systemd cgroups, v2 CPU quota and period, memory, swap and PIDs,
  built-in seccomp and the user namespace. A real native container checks the subordinate UID
  mapping and seccomp. On systems with `kernel.apparmor_restrict_unprivileged_userns` (including
  26.04), the setting stays at its existing value. Docker's rootless restrictions do not
  require relaxing it for this rootful remap. If the probe fails, check
  `sudo journalctl -u capybara-isolation-engine.service` and AppArmor denials in
  `sudo journalctl -k`. See [Docker's user namespace documentation](https://docs.docker.com/engine/security/userns-remap/).
- The script creates a 4 GiB ext4 loop image at `/var/lib/capybara-isolation-vm/state.ext4` and
  mounts it at `/srv/cap-isolate`. Live and test state each have their own `stage` and `binds`
  on that filesystem. The live staging directory inherits GID 10001 so the Compose guard can
  read the host kernel's staged archives. The mount is manual on boot. Rerun setup after a reboot to restore it
  and refresh the kernel's private HAProxy address.
- The runtime is built for the host architecture from the checkout. A temporary loopback registry
  supplies the manifest digest for the guard image and an immutable image ID on the sandbox
  daemon. The registry stops after preloading the images. HAProxy and the guard use
  `docker/compose.extension-isolation.yaml` with private networks and no published ports.
  The host kernel reaches HAProxy directly over the internal Linux bridge.
- The `capybara-isolation-vm` development Compose project puts PostgreSQL, Valkey and SeaweedFS
  on loopback ports 15432, 16379 and 18333. PostgreSQL also exposes a Unix socket to the kernel
  for per-lane PostgreSQL gateways. Setup provisions split roles, enables RLS enforcement,
  and packs and declares the `isolation-load-connector` fixture as an isolated extension. It
  auto-approves the development manifest, runs migrations and installs the bootstrap pins (the
  required isolated object store needs its extension login) before starting the kernel.
  Credentials stay in private files under `~/.local/state/capybara-isolation-vm`. Preserve that
  directory alongside the project's database volume.

### colima on macOS

colima's default VM (Ubuntu 24.04, cgroup v2, a Docker runtime) works as this host; on Apple
Silicon it is arm64. From the main checkout on the Mac (a worktree's `.git` points outside it),
give colima its own Docker config so `colima start` does not switch the Mac's Docker context,
mount only the checkout, read-only (colima mounts it at the same path), and clone it in the VM:

```bash
DOCKER_CONFIG="$HOME/.colima-capybara-docker" colima start --profile capybara-isolation \
  --vm-type vz --cpu 6 --memory 12 --disk 60 --runtime docker --mount "$PWD:r"
colima ssh -p capybara-isolation
# in the VM, with the Mac checkout's path and the branch to run:
git clone --branch <branch> <checkout path> ~/src/capybara-core
cd ~/src/capybara-core && tools/dev/isolation-vm/setup.sh
```

`colima ssh` reuses one SSH connection, so signing out does not pick up the groups the first run
adds: run the second invocation in a fresh login with `sudo -iu "$USER"`, from the checkout.
The kernel listens on TCP 18080 inside the VM. Stop the VM with
`colima stop -p capybara-isolation`; `colima delete -p capybara-isolation` removes it.

### Updating a VM set up by the first version

Update the checkout before running setup. The updated script replaces the original managed
daemon config and unit, and restarts only the dedicated Engine. If the previous daemon has
already removed `docker0`, stop the dedicated Engine and restart the default Docker service once
before rerunning setup. Restarting the default service can interrupt its containers.

```bash
sudo systemctl stop capybara-isolation-engine.service
sudo systemctl restart docker.service
ip link show docker0
tools/dev/isolation-vm/setup.sh
```

Check the kernel from another terminal on the VM after it starts.

```bash
curl --fail http://127.0.0.1:18080/healthz
```

## Exercise the isolated tier

Open a fresh login shell in the same checkout as the runtime build. Load the harness settings,
which select the default Engine for supporting containers and the VM's dedicated Engine for
sandboxes. Run as the same regular user that prepared the VM.

```bash
source "$HOME/.local/state/capybara-isolation-vm/test.env"
umask 022
pnpm exec vitest run packages/testing/test/isolation-load.container.test.ts
pnpm --filter @capybara-hq/testing isolation-load --profile ci --control-only --duration 60s --out /tmp/capybara-isolation-smoke
```

Before running the full two-arm load profile (without `--control-only`), note that `isolation-load`
refuses the production default socket `/run/capybara-isolation-engine/socket/engine.sock` (which
`test.env` exports) as well as any custom production socket set via
`CAPYBARA_EXTENSION_ENGINE_SOCKET_DIR` or `--prod-env`. Point `CAPYBARA_ISOLATION_LOAD_ENGINE_SOCKET`
at a separate harness Engine (with its own socket directory, `userns-remap`, and root-owned UID 0
socket) first, then run:

```bash
CAPYBARA_ISOLATION_LOAD_ENGINE_SOCKET=/run/capybara-load-engine/socket/engine.sock \
  pnpm --filter @capybara-hq/testing isolation-load --profile ci --out /tmp/capybara-isolation-ci
```

Run these commands sequentially. The harness starts its own disposable PostgreSQL, Valkey,
host guard and HAProxy. Keep TCP 2376 free and private while running the harness. Its staging area
is separate from the source kernel's. Confirm the self-test's isolated arm ran and that `report.json`
from the load run shows a completed isolated arm with successful samples. A skipped profile can exit
zero. See the [isolation-load report guide](../../../packages/testing/src/isolation-load/README.md).

After stopping the source kernel, stop the development services from the checkout with the same
Compose project and overlays. This keeps the PostgreSQL volume, the runtime image and the loop
filesystem for the next run.

```bash
source "$HOME/.local/state/capybara-isolation-vm/test.env"
docker compose -p capybara-isolation-vm \
  --env-file "$HOME/.local/state/capybara-isolation-vm/compose.env" \
  -f docker/compose.dev.yaml -f tools/dev/isolation-vm/compose.vm.yaml \
  -f docker/compose.extension-isolation.yaml -f tools/dev/isolation-vm/compose.guard.yaml \
  --profile extension-isolation stop
```
