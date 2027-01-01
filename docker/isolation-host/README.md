# Isolated extension tier on a RHEL 8 or Anolis OS 8 host

`setup.sh` prepares a production Compose host in the RHEL 8 family (Anolis OS 8 with the 4.18
RHCK kernel, Rocky Linux 8, AlmaLinux 8) for the
[supervised third-party extension tier](../../docs/deploy/README.md#supervised-third-party-extensions).
It switches the host to cgroup v2, adds a second rootful Docker Engine with `userns-remap`,
creates a size-bounded state filesystem, loads the release's extension runtime and installs the
guard and HAProxy overlay.

Every replica needs this tier: object storage runs only isolated, and a replica without
`extensionHost.isolation` does not start. For a development host see
[docs/development.md](../../docs/development.md#isolated-extension-host).

It does not change the default Engine's configuration (`/run/docker.sock`, `docker0`,
`/etc/docker/daemon.json`) or its existing networks and containers. On the default Engine it adds
only the guard and HAProxy containers and their two internal networks. Every change is
idempotent, and `--dry-run` prints each command and file it would write without writing
anything. The development VM for Ubuntu is a different setup:
[tools/dev/isolation-vm](../../tools/dev/isolation-vm/README.md).

## Requirements

- Docker CE 26.1 or newer from `download.docker.com` (`/usr/bin/dockerd`, `containerd.service`),
  Compose 2.23 or newer, systemd, and root.
- The release checkout. Run the script from a core checkout at the deployment's tag, for example
  `git clone --depth 1 --branch v<version> https://github.com/capybara-hq/core.git`. The `compose`
  phase copies that release's overlays and refuses a checkout whose version differs from
  `CAPYBARA_VERSION` in the deployment's `.env`.
- Split database roles with dedicated extension logins (the only database layout), with the
  kernel's sealed extension logins
  ([Prepare separate PostgreSQL logins](../../docs/deploy/README.md#prepare-separate-postgresql-logins),
  the [provisioning design](../../docs/superpowers/specs/2026-12-05-extension-login-provisioning-design.md)).
  `precheck` reads them from the running api container's environment (else the Compose model)
  and a mounted `CAPYBARA_CONFIG_FILE`; it cannot see Nacos and then only warns. The design
  keeps isolated extensions refused until the gate authenticates them. The
  script does not create roles.
- PostgreSQL that refuses local socket logins without a password (see [PostgreSQL socket](#postgresql-socket)).
- SELinux disabled or permissive. The script refuses enforcing SELinux; labels for the data root,
  loop filesystem and bind mounts have not been validated.
- The Compose deployment started from its directory with the default files
  (`compose.yaml`, optional `compose.override.yaml`), not with `-f` or `-p`. `precheck` and
  `compose` compare the running api container's Compose labels with that.

## cgroup v2 on the RHEL 8 kernel

Sandboxes need only the `cpu`, `memory` and `pids` controllers. Upstream Linux 4.18 has them on
cgroup v2, with CPU quota and period (`cpu.max`), memory and swap limits (`memory.max`,
`memory.swap.max` with swap accounting), process limits (`pids.max`) and device rules through
cgroup BPF. `precheck` reads the running kernel's config for these before any change.

Upstream 4.18 lacks the v2 `cpuset` controller (5.0) and the freezer (5.2), and I/O weights need
BFQ. Red Hat backports features into its 4.18 kernel, so read `/sys/fs/cgroup/cgroup.controllers`
after the reboot rather than relying on version numbers; sandboxes use none of these.

systemd 239 delegates controllers to a unit with `Delegate=yes`. The `runtime` and `preflight`
phases start a real sandbox and read its `memory.max`, `pids.max` and `cpu.max`, so a kernel that
lists a controller but does not enforce it fails there. With `CONFIG_RT_GROUP_SCHED`, the `cpu`
controller cannot be enabled below a real-time process; `precheck` lists such processes.

The guard gives each sandbox its class CPUs as a CFS quota over a 10 ms period, so a lane that
spends its quota early pauses for at most the rest of 10 ms. With the systemd cgroup driver only
systemd 242 or later keeps that period (`CPUQuotaPeriodUSec`). systemd 239 on the RHEL 8 family
falls back to its own 100 ms period at the next `systemctl daemon-reload`, and `runtime` and
`preflight` warn about it. The CPUs a sandbox gets stay the same and the sandbox still refuses a
quota above its class, so the fallback costs latency, not isolation: a throttled lane can pause
for up to about 50 ms instead of 5 ms. On the 4.3 reference host, 4 of 22 warm tail calls above
14 ms ran in a throttled lane at the 100 ms period (#1519).

## Phases

Run as root from the release checkout. Pass the same layout options to every phase, or none:
`state` and `engine` record them in `/etc/capybara-isolation/host.env`, `compose` records the
deployment in `/etc/capybara-isolation/compose.env`, and later phases and rollbacks read both.

```sh
S=/path/to/core/docker/isolation-host/setup.sh
# External PostgreSQL container (for bundled postgres use: PG="--bundled-postgres"):
PG="--pg-socket /var/lib/capybara-isolation/postgres/socket/.s.PGSQL.5432 --pg-container <postgres container>"
bash "$S" precheck --compose-dir /opt/capybara $PG
bash "$S" cgroup-v2 --dry-run
bash "$S" cgroup-v2          # then reboot in the window and work through the checklist below
bash "$S" state
bash "$S" engine
bash "$S" runtime --runtime-digest <index digest> --compose-dir /opt/capybara
bash "$S" compose --compose-dir /opt/capybara $PG
bash "$S" preflight --compose-dir /opt/capybara
# In the isolation window:
bash "$S" compose --compose-dir /opt/capybara $PG --activate
(cd /opt/capybara && docker compose up -d)   # following docs/deploy/release.md
bash "$S" preflight --compose-dir /opt/capybara
```

| Phase | Changes |
| --- | --- |
| `precheck` | None. Reports `ok`, `todo` (a later phase changes it), `warn` and `BLOCK` (operator action). Exit 0 ready, 1 changes needed, 2 blocked. |
| `inventory [DIR]`, `compare DIR` | Writes only the snapshot directory (mode 0700). |
| `cgroup-v2` | `grubby --update-kernel=ALL --args=systemd.unified_cgroup_hierarchy=1` (and removes `=0`), the same argument in `GRUB_CMDLINE_LINUX` of `/etc/default/grub` (backup first) so a later `grub2-mkconfig` keeps it, and an inventory. Never reboots. |
| `state` | An ext4 image (`--state-size`, default 4G, fully reserved with `fallocate`) at `/var/lib/capybara-isolation/state.ext4`, the mount unit `srv-capyiso.mount` (loop, `nodev,nosuid`, `WantedBy=local-fs.target`), and `/srv/capyiso/state` with `binds` (10002:10002, 0755) and `stage` (10002:10001, 2770). |
| `engine` | Group `capybara-isolate-engine`, locked system account `capybara-isolate-remap` with 65536 subordinate UIDs and GIDs above every allocation and local UID, `/etc/capybara-isolation/daemon.json`, the [CPU-weighted slices](#cpu-weights) `capybara.slice`, `capybara-kernel.slice`, `capybara-data.slice` and `capybara-lanes.slice` (started at once), `capybara-isolation-engine.service`, the data root with a marker file, and `user.max_user_namespaces` only when it is 0. It removes `capyiso.slice`, the sandbox slice of earlier releases. |
| `runtime` | Pulls `capybara-extension-runtime:<version>@sha256:<digest>` on the dedicated Engine, or with `--image-source default` pulls it on the default Engine and loads it into the dedicated one (the image ID is the config digest, so it matches). Probes a sandbox and writes `/etc/capybara-isolation/runtime.env`. |
| `compose` | Checks the PostgreSQL socket, copies `compose.extension-isolation.yaml`, `extension-engine-proxy/haproxy.cfg` and `compose.isolation-host.yaml` (which also sets each service's [slice](#cpu-weights)) into the Compose directory, writes the settings to `.env.isolation`, validates the isolated model and starts the guard and HAProxy. Compose does not read `.env.isolation` on its own, so routine `docker compose` commands keep the serving roles unchanged. |
| `compose --activate` | Also writes a marked block into `.env` (backup first) with `COMPOSE_FILE`, `COMPOSE_PROFILES` and the settings. From then on, every `docker compose up -d` in that directory runs the serving roles on the isolated tier. Run it only in the window. |
| `load-engine` | Only for a load harness's own Engine, not part of a deployment: the four slices, the given Engine's `cgroup-parent` and a `Slice=` drop-in for its unit, optionally the harness's test dockerd's `cgroup-parent` ([CPU weights](#cpu-weights)). |
| `scale-agent` | Only for a 4.3b scale host, not part of a deployment: the [scale agent unit](#the-scale-agent-unit) in `capybara-kernel.slice`, socket-activated by the load account. |
| `preflight` | The [host preflight](../../docs/deploy/README.md#host-preflight), the slices' CPU weights, plus a probe sandbox that must land in `capybara-lanes.slice`; for the recorded deployment, the guard, HAProxy, the PostgreSQL password check, the serving roles' isolation settings and the slice of every running Capybara container. |

A dry run lists every change, including what `compose` would start on the default Engine. Where
a real run would stop now (for example `engine` before the reboot), it prints `STOP` with the
reason, keeps listing the plan, and exits 2.

### The dedicated Engine

- Socket `/run/capybara-isolation-engine/socket/engine.sock`, inside its dedicated `0750`
  `root:capybara-isolate-engine` subdirectory (kept separate from `exec/` and `dockerd.pid` in the
  parent directory) and owned by the non-zero GID of `capybara-isolate-engine`. Only the guard
  container gets that group and mounts `/run/capybara-isolation-engine/socket` read-only at
  `/run/extension-engine`. Access to any Docker socket is root on the host
  (`--privileged --userns=host` bypasses the remap); add no people to it.
- Its own data root (`--data-root`, default `/var/lib/capybara-isolation/docker`; the path must
  name `capybara-isolation` or `capyiso` and must not overlap the default Engine's), exec root,
  pidfile and bridge `capyiso0` (`--bridge-address`, default `10.213.1.1/30`). `iptables`,
  `ip6tables`, IP forwarding and masquerading are off, and the guard starts sandboxes with
  `--network none`. `precheck` refuses a bridge address that overlaps a host route or address.
- The host's containerd (`/run/containerd/containerd.sock`) under its own namespaces, `capyiso`
  and `capyiso-plugins`, so the two Engines never list each other's containers. A restart or
  upgrade of `containerd.service` affects both Engines.
- `userns-remap` to `capybara-isolate-remap`, the systemd cgroup driver and the built-in seccomp
  profile. The unit requires the state mount and the data root's mount, and starts after
  `containerd.service` and before `docker.service`, so the guard the default Engine restores at
  boot finds the socket.
- The unit sets `RuntimeDirectory=capybara-isolation-engine` with `RuntimeDirectoryPreserve=yes`
  (supported by systemd 235+, including RHEL 8's systemd 239) and creates the `socket/`
  subdirectory idempotently (`0750 root:capybara-isolate-engine`) in `ExecStartPre`. When the
  dedicated Engine restarts, the subdirectory's inode stays intact and `dockerd` recreates
  `engine.sock` inside it; the running `extension-engine-guard` container recovers on the next
  request without being restarted. If the guard starts while the dedicated Engine is stopped,
  the preserved directory still satisfies the bind mount (`create_host_path: false`) and Docker's
  restart policy retries until the Engine returns. On a host reboot, `Before=docker.service`
  starts the dedicated Engine and creates `socket/engine.sock` before the default Engine restores
  the guard.
- All sandboxes run in `capybara-lanes.slice` (the Engine's `cgroup-parent`), capped together at
  `--slice-memory` (4G), `--slice-cpu` (200%) and `--slice-tasks` (4096), so extensions cannot
  starve the host's other services. A changed cap is applied to the running slice without
  restarting the Engine. Each sandbox keeps the guard's own limits (192 MiB, half a CPU, 32
  processes) and its own `cpu.max`.

### CPU weights

The caps bound how much the sandboxes may use; the weights decide who runs first when the CPUs
are contended. Measured on the 4.3 reference host (Ubuntu, Linux 6.8, systemd 255, cgroup v2,
Docker with the systemd driver, #1519): the Alibaba Cloud Security Center agent's groups `aegis`,
`aegisMonitor`, `aegisRtap0` and `aegisRtap1` sit at the cgroup root beside `system.slice`, with
weight 100 each and the vendor's own `cpu.max 9500 100000`. `system.slice`, also at 100, held all
of Capybara: the kernel, both Docker Engines, PostgreSQL, Redis and every sandbox lane, each at
100 inside it. Under contention each agent group counted as much as the whole Capybara stack, and
dozens of lanes together outweighed the kernel that serves them. (Earlier releases of this script
put the lanes in `capyiso.slice`, another weight-100 group at the root.)

`engine` installs these slices; systemd nests `capybara-X.slice` inside `capybara.slice`:

| Slice | `CPUWeight` | Holds |
| --- | ---: | --- |
| `capybara.slice` | 1000 | Everything below, at the root beside `system.slice`, `user.slice` and the agents' groups (100 each) |
| `capybara.slice/capybara-kernel.slice` | 400 | The kernel roles (`init`, `api`, `worker`, `gateway`), the dedicated Engine (`capybara-isolation-engine.service`, whose dockerd carries the lanes' create, start and attach traffic), the Engine guard and HAProxy; a kernel started outside Compose, such as a load run |
| `capybara.slice/capybara-data.slice` | 400 | PostgreSQL and Valkey when they run on this host |
| `capybara.slice/capybara-lanes.slice` | 100 | Every sandbox lane, with the caps above |

Under full contention `capybara.slice` gets 1000 of every 1000 + 100 × (other top-level groups)
shares, and inside it the kernel and the data services each get four times what all lanes
together get. Weights only order CPU time under contention: an idle slice gives its share away,
and a lane's `cpu.max` quota still bounds it. The script does not change the security agents,
`docker.service`, `containerd.service` or their weights and caps; the default Engine keeps its
own place in `system.slice`, only the containers we start move. The host containerd and the
container shims also stay in `system.slice`, on the lanes' data path; a formal load run records
`system.slice`'s CPU pressure to show what that costs. Our own dedicated Engine unit runs in
`capybara-kernel.slice` (`Slice=` in its unit), so `engine` restarts it once when it moves.

- **Compose.** `compose.isolation-host.yaml` sets `cgroup_parent: capybara-kernel.slice` on
  `init`, `api`, `worker`, `gateway`, `extension-engine-guard` and `extension-engine-proxy`, and
  `cgroup_parent: capybara-data.slice` on `postgres` and `valkey`. The guard and HAProxy move when
  `compose` recreates them; the serving roles and the data services when the activated
  `docker compose up -d` recreates them in the window. The default Engine must use the systemd
  cgroup driver (the default on cgroup v2), so the name is a slice and not a directory.
  `preflight` reads each running container's cgroup and blocks a guard, HAProxy, or (once
  activated) a serving role or data service outside its slice. PostgreSQL or Valkey on another
  container or host keeps its own placement.
- **A kernel outside Compose** (a source checkout, a load run): start it in
  `capybara-kernel.slice`, for example
  `systemd-run --uid=capybara --slice=capybara-kernel.slice --pty -p WorkingDirectory=/opt/capybara pnpm capybara start`
  (`-p WorkingDirectory=`, not `--same-dir`: RHEL 8's systemd 239 lacks the latter),
  or set `Slice=capybara-kernel.slice` in its service unit. The
  [load harness](../../packages/testing/src/isolation-load/README.md) refuses a `--reference-host`
  run outside it.
- **A load harness Engine.** A formal load run uses this layout with its own Engine, a systemd unit
  beside the default Engine, on a host that may have no dedicated Engine at all. `load-engine`
  applies the layout to it and does nothing else:

  ```sh
  LOAD=(--engine-unit capybara-load-@engine.service --engine-config /etc/capybara-load/engine.json
    --engine-socket /run/capybara-load-engine/socket/engine.sock
    --data-engine-unit capybara-load-@docker.service --data-engine-config /etc/capybara-load/docker.json
    --data-engine-socket /run/capybara-load-docker/docker.sock)   # the --data-engine-* are optional
  bash $S load-engine "${LOAD[@]}"            # again: "Nothing changed"
  bash $S rollback-load-engine "${LOAD[@]}"
  ```

  It installs the four slices (the same units and caps as `engine`; on a host with the dedicated
  Engine the caps come from `host.env`), sets `"cgroup-parent": "capybara-lanes.slice"` in the
  given daemon JSON (only that key; mode and owner kept), and adds the drop-in
  `/etc/systemd/system/UNIT.d/capybara-slice.conf` with `Slice=capybara-kernel.slice`, which also
  records the previous `cgroup-parent`. Before its first change it keeps the daemon JSON and any
  slice file already there (hand-written ones, or the dedicated Engine's) as they were, with mode
  and owner, in `/var/lib/capybara-load-engine/UNIT/` (the directory and each `UNIT/` are root-only,
  `0700`, as the dry run prints). It restarts the unit only when one of those
  changed (or the unit still runs outside the kernel slice), and refuses before writing anything
  while the Engine runs containers. It creates no dockerd, account, bridge, sysctl or mount, and
  needs neither the RHEL 8 family nor the state filesystem.

  The three options must name one Engine, and never the default or the dedicated one: paths are
  compared after `realpath -m` (so `/etc/docker//daemon.json` or `/run/./docker.sock` is refused
  like the plain path), the unit's `ExecStart` must pass `--config-file` with the given config,
  the socket must be in the config's `hosts` or an `-H` of `ExecStart`, and the Engine answering on
  the socket must not have the default or the dedicated Engine's ID.

  The three optional `--data-engine-unit`, `--data-engine-config` and `--data-engine-socket` name the
  harness's test dockerd, the one that runs its PostgreSQL, Valkey and HAProxy containers. They go
  together, follow the same rules (canonical paths, `ExecStart` passes the config, the socket is
  served by it, not the default or the dedicated Engine by path or ID) and must name a dockerd other
  than the `--engine-*` one. `load-engine` then also sets `"cgroup-parent": "capybara-data.slice"` in
  that daemon JSON (only that key, mode and owner kept, the original bytes kept in
  `/var/lib/capybara-load-engine/UNIT/`), and restarts that dockerd, which reads the key only at
  start, when the key changed or the file is newer than the running daemon; it refuses before any
  write while that dockerd runs containers. A config that already names `capybara-data.slice` is
  left alone and nothing is recorded. The test dockerd gets no `Slice=` drop-in: like a deployment's
  `docker.service`, which stays in `system.slice` while Compose moves its PostgreSQL and Valkey, its
  unit stays where it is and only its containers move.

  `rollback-load-engine` puts the kept daemon JSON back byte for byte (if the file changed since,
  it restores only the `cgroup-parent` and leaves the copy for you), removes the drop-in, restarts
  the unit under the same rule, puts kept slice files back and leaves those slices running, and
  removes the others unless the dedicated Engine is installed (a slice that still holds something
  stops when it empties; `capybara.slice` stays as the parent of a kept slice, without its weight).
  With the `--data-engine-*` options it also puts the test dockerd's kept daemon JSON back byte for
  byte (under the same rule) and restarts it when that changed, refusing while it runs containers;
  without them it refuses while a change to that dockerd is recorded. The live cgroup weights are
  back to their defaults as soon as it finishes, with no manual `daemon-reload`: on an Ubuntu 24.04
  host with systemd 255 (2026-12-19) no `capybara*` cgroup was left, `systemctl show -p CPUWeight`
  printed `[not set]`, and the harness Engine was back in `system.slice` at weight 100. The harness's test containers (PostgreSQL, Valkey, HAProxy) go to
  `capybara-data.slice` through their own dockerd's `cgroup-parent`; the harness itself starts with
  `systemd-run --slice=capybara-kernel.slice`: the [reference host steps](../../packages/testing/src/isolation-load/README.md#on-a-deployment-host---reference-host).
- **The scale agent** of a multi-host load run also starts in `capybara-kernel.slice`, as a unit:
  [The scale agent unit](#the-scale-agent-unit).
- **Kubernetes.** The kubelet sets each pod's CPU weight from its CPU request (requests share the
  node in proportion; `BestEffort` pods get the minimum). Give the kernel pods a sized CPU request
  rather than none, and size the sandbox node's requests so lanes do not outweigh the kernel: the
  [Kubernetes notes](../../docs/deploy/README.md#kubernetes).
- **Check.** `systemctl show -p CPUWeight capybara.slice capybara-kernel.slice capybara-data.slice
  capybara-lanes.slice`, `cat /sys/fs/cgroup/capybara.slice/cpu.weight` and, for a container,
  `cat /proc/$(docker inspect -f '{{.State.Pid}}' NAME)/cgroup`.

### Upgrading an existing isolation host

When upgrading an existing host (including moving from the older single-file
`CAPYBARA_EXTENSION_ENGINE_SOCKET` mount to the dedicated `CAPYBARA_EXTENSION_ENGINE_SOCKET_DIR`
read-only directory mount), follow this order as root with the new release checkout. Cross-version
upgrades must also follow [docs/deploy/release.md](../../docs/deploy/release.md#promotion-and-rollback-gates)
(fencing, `init`, and two-org canaries).

1. **Back up as one matched set:** `/opt/capybara/.env`, `/opt/capybara/.env.isolation`,
   `/opt/capybara/compose*.yaml`, `/opt/capybara/extension-engine-proxy/haproxy.cfg`,
   `/etc/capybara-isolation/daemon.json`, `/etc/capybara-isolation/runtime.env`,
   `/etc/capybara-isolation/compose.env`, and
   `/etc/systemd/system/capybara-isolation-engine.service`.
2. **Pre-pull target images** on the default Engine from `/opt/capybara` using the target
   `CAPYBARA_VERSION` and guard digest (explicit `docker pull` or `docker compose pull` with the
   target variables). Note that `setup.sh runtime` pulls on the dedicated Engine unless
   `--image-source default` is passed.
3. **Enter the maintenance window.** Isolated extensions are interrupted from step 4 (`engine`
   restarting the dedicated Engine onto `/run/capybara-isolation-engine/socket/engine.sock`) until
   step 6 (`compose` + `docker compose up -d` recreating the guard, proxy, and serving roles).
4. **Update `.env` and run `engine` -> `runtime` -> `compose` -> `up -d` -> `preflight`:**
   update `CAPYBARA_VERSION` in `/opt/capybara/.env`, remove any unmanaged
   `CAPYBARA_EXTENSION_ENGINE_SOCKET` line outside the managed block, and choose the PostgreSQL
   flags that match the deployment (`--bundled-postgres` for bundled PostgreSQL, or
   `--pg-socket ... --pg-container ...` for an external PostgreSQL container):

```sh
S=/path/to/core/docker/isolation-host/setup.sh
# External PostgreSQL container (for bundled postgres use: PG="--bundled-postgres"):
PG="--pg-socket /var/lib/capybara-isolation/postgres/socket/.s.PGSQL.5432 --pg-container <postgres container>"
bash "$S" engine --compose-dir /opt/capybara $PG     # validates release/version/PG before switching;
                                                     # safe to re-run after an interruption
bash "$S" runtime --runtime-digest <index digest> --compose-dir /opt/capybara
bash "$S" compose --compose-dir /opt/capybara $PG --activate  # omit --activate if not activated yet;
                                                              # adds SOCKET_DIR before updating overlays
(cd /opt/capybara && docker compose up -d)           # follow docs/deploy/release.md for cross-version steps
bash "$S" preflight --compose-dir /opt/capybara
```

> **Notes:**
> - `compose.extension-isolation.yaml` does not fall back to `CAPYBARA_EXTENSION_ENGINE_SOCKET`;
>   missing `CAPYBARA_EXTENSION_ENGINE_SOCKET_DIR` fails Compose config parsing explicitly.
> - On manually configured hosts, remove any old `ExecStartPost=` workaround (such as restarting
>   `extension-engine-guard`) when updating the dedicated Engine's systemd unit.

The state filesystem is a loop image because the root filesystem has no quota. An XFS
filesystem mounted with `prjquota` and a project quota on the state directory also satisfies
the host preflight, but this script supports only the loop image.

### The scale agent unit

**Lab load hosts only; never install this on a production host.** The load account is
effectively root on the host where it runs: the harness's test dockerd is rootful and the account
reaches its socket through its group. Nothing below changes that. The unit's hardening guards
against accidents, not against that account.

A 4.3b scale run ([Two and three nodes](../../docs/deploy/isolation-capacity.md#two-and-three-nodes-43b))
starts an agent on every host over SSH. sshd would start it in the load account's session, outside
`capybara-kernel.slice`, and the load account cannot move itself there, so the harness refuses
that run. `scale-agent` installs the agent as a socket-activated unit instead. Run it as root from a
root-owned copy of this script at the harness checkout's commit, after `load-engine`:

```sh
bash $S scale-agent --agent-user capybara-load --agent-checkout /opt/capybara-load/RUN/scale \
  --agent-node /opt/capybara-load/node/bin --agent-env /root/scale-prep/agent.env
#   again: "Nothing changed"
bash $S rollback-scale-agent
```

- `capybara-scale-agent.socket` listens on `/run/capybara-scale-agent.sock`, mode 0600, owned by
  the load account: no other account can connect. `Accept=yes` with `MaxConnections=1`: each
  connection starts one `capybara-scale-agent@.service` instance, whose stdin and stdout are that
  connection.
- The instance runs as the load account in `capybara-kernel.slice`, in the checkout, with
  `NoNewPrivileges=yes`, `ProtectSystem=strict` and `PrivateTmp=yes`. Two paths are writable:
  - the guard's state directory (`CAPYBARA_ISOLATION_LOAD_STATE_DIRECTORY` from the
    environment file), which holds the sandboxes' bind sources;
  - its `TMPDIR`, `/run/capybara-scale-agent/INSTANCE` (a `RuntimeDirectory`, mode 0700),
    which holds the harness HAProxy's config. systemd removes it once the instance has stopped
    and its mount namespace is gone (an `ExecStopPost` removal would fail with EBUSY while that
    namespace still mounts it), and `/run` is empty after a reboot. `scale-agent` and
    `rollback-scale-agent` clear any directory left there once no instance runs.
  The test Engines must see both in the host's mount namespace. The script therefore compares the
  state directory after `realpath -e` and refuses `/tmp`, `/var/tmp` and anything below them. The agent reaches the test
  dockerd and the harness Engine through their sockets (`DOCKER_HOST`,
  `CAPYBARA_ISOLATION_LOAD_ENGINE_SOCKET`) as a member of their group; a socket on a read-only
  mount still accepts connections.
- `/usr/local/libexec/capybara-scale-agent`, owned by root, is the forced command of the
  controller's SSH key. It relays the SSH session to the socket with Node, started with
  `env -i`, so no variable of the session reaches it. The bootstrap and the
  whole run use that one session; the agent has no listener and the key allows no forwarding.
- The load account starts the agent by connecting and stops it by closing the connection. The
  agent then closes its session, its run unwinds its services and processes, and when it exits
  systemd stops what is left in the unit's cgroup and removes its private `/tmp`. The agent's
  stderr goes to the host's journal (`journalctl -u 'capybara-scale-agent@*'`), never to the
  controller. A failure logged there may include the run's disposable service credentials;
  they die with the run, but treat the journal of a reference host as run data. A root
  `systemctl stop 'capybara-scale-agent@*'` sends SIGTERM, which takes the same path. The load
  account gets no sudo or polkit grant: it cannot start, stop or change this or any other unit.
- `--agent-env` names a file of `KEY=VALUE` lines with plain values: the test Engine settings and,
  on host 1, `CAPYBARA_SCALE_SERVICE_ADDRESS` (its private IPv4 address, where the secondaries
  reach the services directly). The script copies it to
  `/etc/capybara-scale-agent/agent.env` (root, mode 0640, the load account's group) and never
  sources it; it refuses `PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `TMPDIR`, `LD_*`,
  `NODE_OPTIONS`, `NODE_PATH`, `BASH_ENV`, `ENV` and `NODE_EXTRA_CA_CERTS` (only a run's
  replica processes trust its CA, through their own environment).
- The script refuses to install unless sshd's effective settings for the load account
  (`sshd -T -C user=ACCOUNT,…`) are `AllowTcpForwarding no`, `AllowStreamLocalForwarding no`,
  `PermitTunnel no`, `PermitTTY no`, `AllowAgentForwarding no`, `X11Forwarding no`,
  `PermitUserRC no`, `PermitUserEnvironment no` and `AuthenticationMethods publickey`. The
  account's `AuthorizedKeysFile` must be absolute and outside its home, and an existing key file
  must be owned by root and not group or other writable. A `Match User` block sets these:

  ```text
  Match User capybara-load
    AuthorizedKeysFile /etc/ssh/capybara-scale/%u.keys
    AuthenticationMethods publickey
    AllowTcpForwarding no
    AllowStreamLocalForwarding no
    PermitTunnel no
    PermitTTY no
    AllowAgentForwarding no
    X11Forwarding no
    PermitUserRC no
  ```
- The script refuses a load account that is root or in the `docker`, `sudo`, `wheel` or `admin`
  group, a missing slice, checkout, `tsx` or Node, and any change while an agent instance runs.
  It restarts the socket only when the socket unit changed. A new checkout for the next run is
  another `scale-agent` with a new `--agent-checkout`.
- `rollback-scale-agent` stops the socket first, so no connection can start an instance. It then
  refuses if an instance runs, or if `systemctl` cannot tell: it starts the socket again and
  removes nothing. Otherwise it removes both units, the wrapper, the environment, the instances'
  `TMPDIR` parent with any stale directories and
  `/usr/local/libexec` if the install created it and it is empty. `rollback-load-engine` refuses while the agent is
  installed.

### Runtime digest

Take the `capybara-extension-runtime` image index digest from the release and verify its
attestation before passing it:

```sh
docker buildx imagetools inspect ghcr.io/capybara-hq/capybara-extension-runtime:<version>
gh attestation verify oci://ghcr.io/capybara-hq/capybara-extension-runtime@sha256:<digest> \
  --repo capybara-hq/core
```

The dedicated Engine does not inherit the default Engine's proxy or registry mirror. If it cannot
reach the registry, use `--image-source default`. `CAPYBARA_IMAGE_PREFIX` in `.env` applies.

### PostgreSQL socket

`extensionHost.isolation.postgresSocket` is the upstream PostgreSQL Unix socket. The serving
roles mount its directory read-only at the same path; each sandbox gets only a per-lane gate
socket in `stage` that pins its login and database. The sandbox holds no database password: it
proves itself to the gate with a single-use token of its lane, and the gate logs in upstream by
SCRAM-SHA-256 with the password the kernel keeps sealed (no TLS on the Unix socket).

- The socket must not accept password-less logins. The official PostgreSQL image initializes
  `local all all trust`, which would make anything that reaches the socket a database superuser.
  Change every `local` line in `pg_hba.conf` to `scram-sha-256` and reload
  (`SELECT pg_reload_conf();`). Local administration then needs a password.
  `precheck`, `compose` and `preflight` run `psql -w` as the superuser inside the server's
  container and require the login to be refused; `compose` stops otherwise.
- Publish the socket directory below a root-owned 0700 directory, so local accounts cannot reach
  it and only bind mounts can: `/var/lib/capybara-isolation/postgres/socket`. It stays off the
  state filesystem, which extensions can fill.
- Bundled `postgres` service: pass `--bundled-postgres`. `compose` creates that directory and
  `compose.isolation-postgres.yaml` binds it to `/var/run/postgresql`. The activated `up -d`
  recreates `postgres` (a database restart in the window).
- Another PostgreSQL container on the host: create the directory
  (`install -d -m 0700 /var/lib/capybara-isolation/postgres`), recreate that container with
  `-v /var/lib/capybara-isolation/postgres/socket:/var/run/postgresql` (coordinate with its
  owners), and pass `--pg-socket …/socket/.s.PGSQL.5432 --pg-container NAME`.

## Reboot impact checklist

The cgroup v2 switch needs one reboot. Everything on the host restarts.

### What the reboot affects

- Every process and container on the host stops. Downtime is the boot, Docker's start and each
  container's health checks.
- The default Engine starts containers with `restart: always` and `unless-stopped` (not those
  stopped by hand). Containers with `restart: no` stay down.
- Unless `/etc/docker/daemon.json` pins `native.cgroupdriver`, the default Engine moves from the
  `cgroupfs` to the `systemd` driver. Container cgroups become `system.slice/docker-<id>.scope`. A
  container with a `cgroup_parent`, or a daemon-wide `cgroup-parent`, that is not a `NAME.slice`
  fails to start.
- Lost at reboot: filesystems mounted by hand, runtime sysctls not in `/etc/sysctl.d`, routes,
  rules and firewall entries added by hand, `/run` and tmpfs contents, `nohup`, `screen` and
  `tmux` jobs, long-lived processes outside service units, and services that run but are not
  enabled.
- Packages updated since the last boot take effect, including a newer default kernel.
- If `srv-capyiso.mount` fails at boot, the host still boots, but the dedicated Engine, the guard
  and Capybara's serving roles (which bind `stage`) do not start.
- Remote access: if SSH reaches the host through a VPN or tunnel on this or another host, that
  service must be enabled. Keep the cloud console ready. Reboot a host that serves the VPN for
  others separately from the hosts reached through it.

`precheck` reports: running services that are not enabled, mounts without an fstab line or unit,
the Docker data root's mount and its `nofail` or `noauto` options, `findmnt --verify` errors,
running containers without a restart policy, `on-failure` ones and stopped `always` ones, the
container settings below, a different default kernel, pending package restarts
(`needs-restarting -r`), enabled `cgconfig` or `cgred`, host cgroups made outside systemd (with
a note for the Alibaba Cloud Security Center agent), and user-space real-time processes (kernel
threads always stay in the root cgroup). Only the container review needs `jq`
(`dnf -y install jq`). It cannot see hand-made runtime state; `inventory` saves it for `compare`: active and enabled units,
mounts, addresses, IPv4 and IPv6 routes, `ip rule`, listening ports, `iptables-save`,
`nft list ruleset`, `sysctl -a`, loaded modules, swap and transparent huge pages, and containers
with state, restart policy and health. Write down jobs in `screen` or `tmux` by hand.

### Workloads to check on cgroup v2

- Java: JDK 8u372+, 11.0.16+ and 15+ read cgroup v2 limits. Older JVMs size the heap and threads
  from host memory and CPUs, and the container is OOM-killed. Compare
  `java -XX:+PrintFlagsFinal -version | grep -E 'MaxHeapSize|ActiveProcessorCount'` before and after.
  This includes Elasticsearch, Kafka, ZooKeeper, Nacos, Jenkins and Tomcat images.
- Node.js before 20 ignores cgroup v2 memory for the default heap. Go programs using
  `automaxprocs` older than 1.5 read only cgroup v1. .NET before 5 reads only cgroup v1.
- MySQL, MariaDB and other databases: compare the memory they report with the container limit.
- A container running systemd as PID 1 with systemd older than 247 (CentOS 7 images) needs v1.
- Nested runtimes (Docker-in-Docker, kind, k3s) and tools that read
  `/sys/fs/cgroup/<controller>/…` (old cAdvisor, monitoring and security agents) need v2 support.
- cpuset limits, blkio weights and `docker pause` work only if the kernel provides the matching
  v2 controller; kernel memory limits, swappiness and OOM-kill disable stop applying.

`precheck` names the containers whose image, settings or version variables match these cases.

### Alibaba Cloud Security Center agent

On Alibaba Cloud ECS hosts, the Security Center agent (processes `AliYunDun`,
`AliYunDunMonitor`, `AliYunDunUpdate` under `/usr/local/aegis`) limits its own resource use. The
console sets the limit per server under *System Configuration > Feature Settings > Agent
Settings*. Low Consumption mode caps memory at 200 MB and CPU at 10% (the default), Smooth mode
at 300 MB and 30%, and Custom mode lets you choose. On Linux the CPU threshold applies to one core.
If the agent goes over its limit, it stops working until usage drops. Alibaba's vulnerability FAQ
says the memory limit "is typically managed by a control group (cgroup) named `aegisRtap0`".
When a scan exceeds it, the kernel OOM-kills the scanning process `ALiSecCheck`, which "is normal
behavior and does not indicate a system-wide memory shortage". On a cgroup v1 host `precheck`
shows these groups as `aegis*` directories created outside systemd.

Alibaba's documentation (checked December 2026) does not say how the agent behaves on cgroup v2.
Check it on the first host you switch:

1. Before the reboot: `ls -d /sys/fs/cgroup/*/aegis*` and the agent's status in the Security
   Center console (online, protection mode).
2. After the reboot: `pgrep -a AliYunDun` lists its processes, and the console shows the server
   online with the same mode.
3. Find its cgroup: `grep -l . /sys/fs/cgroup/aegis*/cgroup.procs` or `cat /proc/$(pgrep -x AliYunDun)/cgroup`.
   If it created a v2 group, its `memory.max` should show the console's limit. If it runs
   unconfined in a systemd unit or session scope, its cap is not enforced by the kernel; watch
   its memory during the next scan and raise it with Alibaba Cloud support.
4. `dmesg | grep -i ALiSecCheck`: OOM kills of `ALiSecCheck` inside its own cgroup are the
   documented behaviour, not a host problem.

Do not move the agent's processes or cap it with `systemctl set-property` yourself; the console
setting is the supported control. Sources: the
[agent settings](https://www.alibabacloud.com/help/en/security-center/user-guide/enable-features-on-the-agent-settings-tab)
and [vulnerability FAQ](https://www.alibabacloud.com/help/en/security-center/user-guide/faq-about-risk-management)
pages, and Alibaba Cloud Linux's
[cgroup v1 and v2 comparison](https://help.aliyun.com/en/alinux/differences-between-cgroup-v1-and-cgroup-v2).

### Before the reboot

1. Run `precheck` and resolve every `warn` in "Reboot impact": enable services that must return,
   add fstab lines or units for hand mounts, set restart policies.
2. Back up the Capybara database as for a release upgrade, and tell the owners of other services
   on the host about the window.
3. Run `cgroup-v2`. It saves an inventory.

### After the reboot

1. `bash docker/isolation-host/setup.sh compare <inventory>`. Every missing service, port,
   container, mount, route, rule and sysctl needs an explanation. Docker's own rules change with
   container addresses.
2. `stat -fc %T /sys/fs/cgroup` prints `cgroup2fs`; `cat /sys/fs/cgroup/cgroup.controllers` lists
   `cpu memory pids`; `docker info` shows `Cgroup Version: 2`.
3. `systemctl --failed` is empty or unchanged, and `journalctl -b -p err` shows nothing new.
4. Every expected container runs and is healthy (`docker ps -a`, `docker compose ps` in each
   project). `docker stats --no-stream` shows the expected memory limits. Check the Java,
   database and Node.js containers as above.
5. Capybara: every role's `/readyz` answers 200 and the logs show no errors. Once the dedicated
   Engine is set up, `preflight` passes after every later reboot too.
6. Run `precheck` again; the cgroup section is `ok`.

If a workload cannot run on cgroup v2, roll back to v1 (below) and keep isolation off on that host.
If the host fails to boot properly, select the entry in the console's GRUB menu, press `e`, remove
`systemd.unified_cgroup_hierarchy=1` from the `linux` line, boot with Ctrl-X, then run
`rollback-cgroup` to make it permanent.

## Rollback

Undo in reverse order. Each step takes `--dry-run` and refuses while the next layer still uses
what it removes.

1. `rollback-compose` stops and removes the guard and HAProxy, removes the `.env` block (backup
   first), `.env.isolation` and the overlays. Then, inside the window (the rollback gate in
   [the release runbook](../../docs/deploy/release.md#promotion-and-rollback-gates)), recreate the
   serving roles without isolation with `docker compose up -d` (with `--bundled-postgres` this also
   recreates `postgres`), and remove the two networks it prints. The `.env.bak-isolation-*`
   backups hold secrets; delete them when no longer needed.
2. `rollback-engine` removes sandboxes, stops and disables the dedicated Engine and removes its
   unit, the four slices, configuration, `runtime.env`, managed sysctl and bridge. For the
   preserved runtime directory `/run/capybara-isolation-engine`, it never deletes any file or
   socket inside it: only after confirming the service is stopped with no remaining processes, no
   mounts at or under the directory, and verified ownership does it `rmdir` empty socket/runtime
   directories (otherwise it leaves the path intact with a warning). `--purge` also deletes the
   recorded data root (only after confirming it carries the marker or remap directory and has no
   mount at or under it), the Engine's containerd namespaces, the remap account with its
   subordinate IDs, and the socket group.
3. `rollback-state` unmounts the state filesystem and removes its unit; it refuses while any
   container still binds it. `--purge` deletes the image.
4. `rollback-cgroup` removes the kernel argument from the boot entries and `/etc/default/grub`
   and saves an inventory. Reboot in a window, then run `compare` and the checklist above.

Isolation can stay off on a cgroup v2 host; step 4 is only for workloads that need v1.

### Rolling back an isolation upgrade to the previous isolation release

Restoring the socket mount alone is not a full cross-version rollback: before downgrading
Capybara binaries, confirm schema compatibility and rollback safety per
[docs/deploy/release.md](../../docs/deploy/release.md#promotion-and-rollback-gates). Never use
`--purge` when reverting to a previous isolation release.

1. Restore the entire backed-up set together: `/etc/systemd/system/capybara-isolation-engine.service`,
   `/etc/capybara-isolation/daemon.json`, `/etc/capybara-isolation/runtime.env`,
   `/etc/capybara-isolation/compose.env`, `/opt/capybara/compose*.yaml`,
   `/opt/capybara/extension-engine-proxy/haproxy.cfg`, `/opt/capybara/.env`, and
   `/opt/capybara/.env.isolation`.
2. Reload systemd and restart the dedicated Engine:
   `systemctl daemon-reload && systemctl restart capybara-isolation-engine.service`.
3. Verify the previous `IMAGE_ID` from `/etc/capybara-isolation/runtime.env` still exists on the
   dedicated Engine (`docker --host unix://<previous-socket> image inspect <IMAGE_ID>`).
4. Recreate the containers:
   - Activated deployment:
     `(cd /opt/capybara && docker compose up -d --force-recreate extension-engine-guard extension-engine-proxy && docker compose up -d)`.
   - Staged-only (not activated) deployment: pass the staged files and env files explicitly
     (`(cd /opt/capybara && docker compose --env-file .env --env-file .env.isolation -f compose.yaml -f compose.extension-isolation.yaml -f compose.isolation-host.yaml --profile extension-isolation up -d --force-recreate extension-engine-guard extension-engine-proxy)` — adding `-f compose.override.yaml` or `-f compose.isolation-postgres.yaml` if present).
5. Run the previous release checkout's `bash /path/to/prev-core/docker/isolation-host/setup.sh preflight --compose-dir /opt/capybara`
   and confirm `/readyz` returns 200 on every serving role.

`rollback-load-engine` undoes `load-engine` on its own, and `rollback-scale-agent` undoes
`scale-agent` (before `rollback-load-engine`); neither is part of a deployment's order.

## Tests

CI (`.github/workflows/isolation-host.yml`) runs ShellCheck and validates the overlays; dry-runs
every phase in Rocky Linux 8, AlmaLinux 8 and Anolis OS 8.8 containers on a read-only root,
including `cgroup-v2` against a stand-in `grubby` and kernel config; and on an Ubuntu 24.04
runner (`--any-os`) runs `precheck`, `inventory` and `compare`, then state, engine, the real
extension runtime built from the checkout, compose with the real guard and HAProxy against a
PostgreSQL that requires passwords (and refuses one that trusts local logins), staged and
activated, `preflight`, an Engine restart, and every rollback with `--purge`, checking that the
default Engine's bridge and a running container survive. That sequence also ran in a Rocky
Linux 8 container booting systemd 239 with Docker CE 26.1.3. Neither runs the 4.18 kernel;
`precheck` and the sandbox probe check the kernel on the host itself.

For `load-engine`, the dry runs also refuse other spellings of the default and dedicated Engines'
config and socket paths (for `--engine-*` and `--data-engine-*`), a test dockerd that names the
harness Engine's unit, config or socket, and incomplete `--data-engine-*`; they plan the state
directories `0700`. A separate Ubuntu job runs a stand-in load harness Engine and test dockerd (two
instances of a template unit): refusals for a doubled slash, `/./`, a config the unit does not
start with, a socket the config does not serve and a bind-mounted alias of the default Engine's
socket, for both; the refusal while either runs a container; the slices, cgroup-parent and
drop-in, a container landing in the lanes slice and a PostgreSQL-like one in the data slice, the
test dockerd's unit left in `system.slice`, and the state directories `0700` (also when an earlier
run left them `755`); a second run that changes and restarts nothing; that nothing of the
production setup appeared; and `rollback-load-engine` refusing without the `--data-engine-*` while
their change is recorded, then restoring both daemon JSONs' bytes and mode and a hand-written
slice with its drop-in, also for configs that already named their slices. The job's sequence was
also run in that Rocky Linux 8 systemd 239 container.

The same job installs `scale-agent` for a stand-in load account and checkout: the refusals (an
account in the docker group, a state directory below `/tmp`, an environment that sets `PATH`), a
connection through the forced-command wrapper starting the agent as that account in
`capybara-kernel.slice` with the hardening above, the socket refusing another account, the load
account unable to start or stop units, the session's end stopping the instance, the refusals
while it runs (also of `rollback-load-engine`), a second run with no change, and the rollback.
