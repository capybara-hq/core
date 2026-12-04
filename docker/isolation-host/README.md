# Isolated extension tier on a RHEL 8 or Anolis OS 8 host

`setup.sh` prepares a production Compose host in the RHEL 8 family (Anolis OS 8 with the 4.18
RHCK kernel, Rocky Linux 8, AlmaLinux 8) for the
[supervised third-party extension tier](../../docs/deploy/README.md#supervised-third-party-extensions).
It switches the host to cgroup v2, adds a second rootful Docker Engine with `userns-remap`,
creates a size-bounded state filesystem, loads the release's extension runtime and installs the
guard and HAProxy overlay. It never changes the default Engine (`/run/docker.sock`, `docker0`,
`/etc/docker/daemon.json`, its networks or its containers).

Every change is idempotent, and `--dry-run` prints each command and file it would write
without writing anything. The development VM for Ubuntu is a different setup:
[tools/dev/isolation-vm](../../tools/dev/isolation-vm/README.md).

## Requirements

- Docker CE 26.1 or newer from `download.docker.com` (`/usr/bin/dockerd`, `containerd`), Compose
  2.23 or newer, systemd, and root.
- The release checkout. Run the script from a core checkout at the deployment's tag, for example
  `git clone --depth 1 --branch v<version> https://github.com/capybara-hq/core.git`. The `compose`
  phase copies that release's overlays and refuses a checkout whose version differs from
  `CAPYBARA_VERSION` in the deployment's `.env`.
- Split database roles and dedicated extension logins
  ([Prepare separate PostgreSQL logins](../../docs/deploy/README.md#prepare-separate-postgresql-logins)).
  `precheck` reports them. The script does not create them.
- SELinux disabled or permissive. The script refuses enforcing SELinux; labels for the data root,
  loop filesystem and bind mounts have not been validated.

## What cgroup v2 provides on Linux 4.18

`precheck` reads the running kernel's config before any change. Sandboxes need only the `cpu`,
`memory` and `pids` controllers, which 4.18 provides on cgroup v2:

| Need | cgroup v2 on 4.18 |
| --- | --- |
| CPU quota and period (`cpu.max`) | Yes (`CONFIG_CFS_BANDWIDTH`) |
| Memory limit, swap limit (`memory.max`, `memory.swap.max`) | Yes, swap with swap accounting |
| Process limit (`pids.max`) | Yes |
| Device rules | Yes, cgroup BPF (`CONFIG_CGROUP_BPF`) |
| `cpuset` | No, added in Linux 5.0. Docker drops cpuset limits |
| Freezer (`docker pause`) | No, added in Linux 5.2 |
| I/O weight (`blkio_config.weight`) | No without BFQ; `io.max` limits work |

systemd 239 delegates `cpu`, `memory`, `pids` and `io` to a unit with `Delegate=yes`. Docker
reports `CpuCfsQuota`, `CpuCfsPeriod`, `MemoryLimit`, `SwapLimit` and `PidsLimit` from the root
cgroup's controllers. The `runtime` and `preflight` phases start a real sandbox and read its
`memory.max`, `pids.max` and `cpu.max`, so a kernel that lists a controller but does not
enforce it fails there. With `CONFIG_RT_GROUP_SCHED`, the `cpu` controller cannot be enabled
below a real-time process; `precheck` lists such processes.

## Phases

Run as root from the release checkout. Pass the same layout options to every phase, or none:
`state` and `engine` record them in `/etc/capybara-isolation/host.env`, and later phases and
rollbacks read them from there.

```sh
bash docker/isolation-host/setup.sh precheck --compose-dir /opt/capybara \
  --pg-socket /srv/pg-socket/.s.PGSQL.5432 --pg-container <postgres container>
bash docker/isolation-host/setup.sh cgroup-v2 --dry-run
bash docker/isolation-host/setup.sh cgroup-v2      # then reboot in the window
bash docker/isolation-host/setup.sh compare /var/lib/capybara-isolation/inventory/pre-cgroup-v2-<time>
bash docker/isolation-host/setup.sh state
bash docker/isolation-host/setup.sh engine
bash docker/isolation-host/setup.sh runtime --runtime-digest <index digest> --compose-dir /opt/capybara
bash docker/isolation-host/setup.sh compose --compose-dir /opt/capybara --pg-socket /srv/pg-socket/.s.PGSQL.5432
bash docker/isolation-host/setup.sh preflight --compose-dir /opt/capybara
```

| Phase | Changes |
| --- | --- |
| `precheck` | None. Reports `ok`, `todo` (a later phase changes it), `warn` and `BLOCK` (operator action). Exit 0 ready, 1 changes needed, 2 blocked. |
| `inventory [DIR]`, `compare DIR` | Writes only the snapshot directory (mode 0700). |
| `cgroup-v2` | `grubby --update-kernel=ALL --args=systemd.unified_cgroup_hierarchy=1` (and removes `=0`). New kernels inherit it from `kernelopts`. Saves an inventory. Never reboots. |
| `state` | A sparse ext4 image (`--state-size`, default 4G) at `/var/lib/capybara-isolation/state.ext4`, the mount unit `srv-capyiso.mount` (loop, `nodev,nosuid`, `WantedBy=local-fs.target`), and `/srv/capyiso/state` with `binds` (10002:10002, 0755) and `stage` (10002:10001, 2770). |
| `engine` | Group `capybara-isolate-engine`, locked system account `capybara-isolate-remap` with 65536 subordinate UIDs and GIDs above every existing allocation, `/etc/capybara-isolation/daemon.json`, `capyiso.slice`, `capybara-isolation-engine.service`, and `user.max_user_namespaces` only when it is 0. |
| `runtime` | Pulls `capybara-extension-runtime:<version>@sha256:<digest>` on the dedicated Engine, or with `--image-source default` pulls it on the default Engine and loads it into the dedicated one (the image ID is the config digest, so it matches). Probes a sandbox and writes `/etc/capybara-isolation/runtime.env`. |
| `compose` | Copies `compose.extension-isolation.yaml`, `extension-engine-proxy/haproxy.cfg` and `compose.isolation-host.yaml` into the Compose directory, writes a marked block into `.env` (backup first), validates the model and starts the guard and HAProxy. The serving roles change on the next `docker compose up -d`. |
| `preflight` | The [host preflight](../../docs/deploy/README.md#host-preflight) plus a probe sandbox; with `--compose-dir`, the guard, HAProxy and the serving roles' isolation settings. |

A dry run lists every change. Where a real run would stop now (for example `engine` before the
reboot), it prints `STOP` with the reason, keeps listing the plan, and exits 2.

### The dedicated Engine

- Socket `/run/capybara-isolation-engine/engine.sock`, owned by the non-zero GID of
  `capybara-isolate-engine`. Only the guard container gets that group. Membership is
  root-equivalent on the dedicated Engine; add no people to it.
- Its own containerd, data root (`--data-root`, default `/var/lib/capybara-isolation/docker`),
  exec root and bridge `capyiso0` (`--bridge-address`, default `10.213.1.1/30`). `iptables`,
  `ip6tables`, IP forwarding and masquerading are off, and the guard starts sandboxes with
  `--network none`. `precheck` refuses a bridge address that overlaps a host route or address.
- `userns-remap` to `capybara-isolate-remap`, the systemd cgroup driver and the built-in
  seccomp profile. The unit requires the state mount and the data root's mount.
- All sandboxes run in `capyiso.slice`, capped together at `--slice-memory` (4G),
  `--slice-cpu` (200%) and `--slice-tasks` (4096), so extensions cannot starve the host's
  other services. Each sandbox keeps the guard's own limits (192 MiB, half a CPU, 32 processes).

The state filesystem is a loop image because the root filesystem has no quota. An XFS
filesystem mounted with `prjquota` and a project quota on the state directory also satisfies
the host preflight, but this script supports only the loop image.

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
socket in `stage`.

- Bundled `postgres` service: pass `--bundled-postgres`. `compose.isolation-postgres.yaml` binds
  `/srv/capyiso/pg` to its `/var/run/postgresql`. Recreate `postgres` in the window.
- Any other PostgreSQL on the host: bind its socket directory to a host directory (for a
  container, `-v /srv/pg-socket:/var/run/postgresql`, which recreates it; coordinate with its
  owners) and pass `--pg-socket /srv/pg-socket/.s.PGSQL.5432`.
- The socket must not accept password-less logins. The official PostgreSQL image initializes
  `local all all trust`, which would let anything with the socket log in as any role, the
  superuser included. Change every `local` line in `pg_hba.conf` to `scram-sha-256` and reload
  (`SELECT pg_reload_conf();`). Local administration then needs `-h 127.0.0.1` and a password.
  `precheck --pg-container NAME` reads the `local` lines.

## Reboot impact checklist

The cgroup v2 switch needs one reboot. Everything on the host restarts.

### What the reboot affects

- Every process and container on the host stops. Downtime is the boot, Docker's start and each
  container's health checks.
- The default Engine starts containers with `restart: always` and `unless-stopped` (not those
  stopped by hand). Containers with `restart: no` stay down. `precheck` lists running containers
  without a restart policy, `on-failure` ones to check, and stopped `always` ones that will start.
- Unless `/etc/docker/daemon.json` pins `native.cgroupdriver`, the default Engine moves from the
  `cgroupfs` to the `systemd` driver. Container cgroups become `system.slice/docker-<id>.scope`. A
  container with a `cgroup_parent` that is not a `NAME.slice` fails to start.
- Lost at reboot: filesystems mounted by hand (no fstab line or unit), including a Docker data
  root on a data disk, runtime sysctls not in `/etc/sysctl.d`, routes and firewall rules added by
  hand, `/run` and tmpfs contents, `nohup`, `screen` and `tmux` jobs, and services that run but
  are not enabled. `precheck` reports each.
- If the default boot entry has a newer kernel than the running one, the reboot also upgrades the
  kernel. `precheck` shows it.
- Remote access: if SSH reaches the host through a VPN or tunnel on this or another host, that
  service must be enabled. Keep the cloud console ready. Reboot a host that serves the VPN for
  others separately from the hosts reached through it.

### Workloads to check on cgroup v2

- Java: JDK 8u372+, 11.0.16+ and 15+ read cgroup v2 limits. Older JVMs size the heap and threads
  from host memory and CPUs, and the container is OOM-killed. Compare
  `java -XX:+PrintFlagsFinal -version | grep -E 'MaxHeapSize|ActiveProcessorCount'` before and after.
  This includes Elasticsearch, Kafka, ZooKeeper, Nacos, Jenkins and Tomcat images.
- MySQL and MariaDB: check settings derived from memory (`innodb_dedicated_server`) and explicit
  buffer pool sizes against the container limit.
- Node.js before 20 ignores cgroup v2 memory for the default heap. Go before 1.25 sets
  `GOMAXPROCS` from host CPUs unless the program uses `automaxprocs` 1.5 or newer. .NET 5+ reads v2.
- A container running systemd as PID 1 with systemd older than 247 (CentOS 7 images) needs v1.
- Tools that read `/sys/fs/cgroup/<controller>/…` (old cAdvisor, monitoring and security agents)
  need v2 support. `precheck` lists containers that mount `/sys/fs/cgroup` and host cgroups made
  outside systemd, often by cloud agents, and warns about enabled `cgconfig` or `cgred`.
- cpuset limits, blkio weights and kernel memory limits stop applying; `docker pause` fails.

`precheck` prints the containers whose image or version variables suggest these runtimes.

### Before the reboot

1. Run `precheck` and resolve every `warn` in "Reboot impact": enable services that must return,
   add fstab lines or units for hand mounts, set restart policies.
2. Back up the Capybara database as for a release upgrade, and tell the owners of other services
   on the host about the window.
3. Run `cgroup-v2`. It saves an inventory: units, enabled units, mounts, addresses, routes,
   `iptables-save`, listening ports, and containers with state, restart policy and health.

### After the reboot

1. `bash docker/isolation-host/setup.sh compare <inventory>`. Every missing service, port,
   container, mount and route needs an explanation. Docker rules change with container addresses.
2. `stat -fc %T /sys/fs/cgroup` prints `cgroup2fs`; `cat /sys/fs/cgroup/cgroup.controllers` lists
   `cpu memory pids`; `docker info` shows `Cgroup Version: 2`.
3. `systemctl --failed` is empty or unchanged, and `journalctl -b -p err` shows nothing new.
4. Every expected container runs and is healthy (`docker ps -a`, `docker compose ps` in each
   project). `docker stats --no-stream` shows the expected memory limits. Check the Java, MySQL and
   Node.js containers as above.
5. Capybara: every role's `/readyz` answers 200 and the logs show no errors.
6. Run `precheck` again; the cgroup section is `ok`.

If a workload cannot run on cgroup v2, roll back to v1 (below) and keep isolation off on that host.
If the host fails to boot properly, select the entry in the console's GRUB menu, press `e`, remove
`systemd.unified_cgroup_hierarchy=1` from the `linux` line, boot with Ctrl-X, then run
`rollback-cgroup` to make it permanent.

## Rollback

Undo in reverse order. Each step takes `--dry-run`.

1. `rollback-compose --compose-dir DIR` stops and removes the guard and HAProxy, removes the
   overlays and the `.env` block (backup first). Then recreate the serving roles without
   isolation inside the window (the rollback gate in
   [the release runbook](../../docs/deploy/release.md#promotion-and-rollback-gates)) with
   `docker compose up -d`, and remove the two networks it prints.
2. `rollback-engine` removes sandboxes, stops and disables the dedicated Engine and removes its
   unit, slice, configuration, `runtime.env`, managed sysctl and bridge. `--purge` also deletes its
   data root, the remap account with its subordinate IDs, and the socket group.
3. `rollback-state` unmounts the state filesystem and removes its unit. `--purge` deletes the image.
4. `rollback-cgroup` removes the kernel argument and saves an inventory. Reboot in a window, then
   run `compare` and the checklist above.

Isolation can stay off on a cgroup v2 host; step 4 is only for workloads that need v1.

## Tests

CI runs ShellCheck, the dry runs in Rocky Linux 8, AlmaLinux 8 and Anolis OS 8.8 containers with a
read-only root, and a full run on an Ubuntu 24.04 runner with `--any-os`: state, engine (twice),
runtime from both sources, compose, preflight and every rollback with `--purge`, checking that the
default Engine's bridge and a running container survive. The same sequence was run in a Rocky
Linux 8 container booting systemd 239 with Docker CE 26.1.3. Neither runs the 4.18 kernel;
`precheck` and the sandbox probe check the kernel on the host itself.
