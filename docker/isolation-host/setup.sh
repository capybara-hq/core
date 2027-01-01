#!/usr/bin/env bash
# Prepare a RHEL 8 family host (Anolis OS 8, Rocky Linux 8, AlmaLinux 8) for the isolated
# extension tier of a production Compose deployment. README.md beside this file is the guide:
# the phases, the reboot impact checklist and the rollback order. load-engine applies only the CPU
# weight slices to a load harness's own Engine, on any systemd host with cgroup v2; scale-agent
# installs the 4.3b scale agent as a socket-activated service in capybara-kernel.slice.
set -Eeuo pipefail
# Disable tracing even when the caller used bash -x: some steps handle credential-bearing config.
set +x
umask 022
export LC_ALL=C

script_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)

# Fixed names. The dedicated Engine never shares a socket, bridge, data root or slice with the
# default Engine, which keeps /run/docker.sock, docker0 and its networks.
engine_service=capybara-isolation-engine.service
engine_group=capybara-isolate-engine
remap_user=capybara-isolate-remap
config_dir=/etc/capybara-isolation
daemon_config=$config_dir/daemon.json
runtime_env=$config_dir/runtime.env
unit_file=/etc/systemd/system/$engine_service
# CPU weights (#1519). capybara.slice sits at the root beside system.slice and the host's other
# top-level groups (weight 100 each, cloud security agents included), so under contention all of
# Capybara together gets ten shares to their one. systemd nests NAME-SUB.slice under NAME.slice:
# inside it the kernel roles and their data services outweigh all sandbox lanes together.
top_slice=capybara.slice
top_weight=1000
kernel_slice=capybara-kernel.slice
kernel_weight=400
data_slice=capybara-data.slice
data_weight=400
# The dedicated Engine's cgroup-parent: every sandbox lane, capped together (--slice-*).
slice=capybara-lanes.slice
lanes_weight=100
slice_file=/etc/systemd/system/$slice
# The weighted parents and siblings of the lanes slice, as UNIT:WEIGHT.
weight_slices="$top_slice:$top_weight $kernel_slice:$kernel_weight $data_slice:$data_weight"
# The sandbox slice before #1519, a root-level sibling of system.slice: engine removes it.
legacy_slice_file=/etc/systemd/system/capyiso.slice
engine_runtime_dir=/run/capybara-isolation-engine
engine_socket_dir=$engine_runtime_dir/socket
engine_socket=$engine_socket_dir/engine.sock
engine_socket_ok=false
env_backup_path=
bridge=capyiso0
sysctl_file=/etc/sysctl.d/90-capybara-isolation.conf
data_marker=.capybara-isolation-engine
grub_defaults=/etc/default/grub
lib_dir=/var/lib/capybara-isolation
cgroup_arg=systemd.unified_cgroup_hierarchy=1
guard_uid=10002
kernel_gid=10001
env_begin='# BEGIN capybara-isolation-host'
env_end='# END capybara-isolation-host'
env_keys='COMPOSE_FILE|COMPOSE_PROFILES|CAPYBARA_EXTENSION_GUARD_DIGEST|CAPYBARA_EXTENSION_ENGINE_SOCKET|CAPYBARA_EXTENSION_ENGINE_SOCKET_DIR|CAPYBARA_EXTENSION_ENGINE_SOCKET_GID|CAPYBARA_EXTENSION_ENGINE_STATE_DIRECTORY|CAPYBARA_EXTENSION_RUNTIME_IMAGE_ID|CAPYBARA_EXTENSION_POSTGRES_SOCKET|CAPYBARA_EXTENSION_POSTGRES_SOCKET_DIR'

# Options.
command=
dry_run=false
any_os=false
purge=false
start_proxy=true
activate=false
compose_dir=
pg_socket=
pg_container=
bundled_postgres=false
runtime_digest=
version=
image_prefix=
image_prefix_set=false
image_source=dedicated
release_dir=
inventory_dir=
# load-engine: the load harness's own Engine (its unit, daemon JSON and socket), and optionally its
# test dockerd (PostgreSQL, Valkey, HAProxy).
load_unit='' load_config='' load_socket=''
data_unit='' data_config='' data_socket=''
# scale-agent: the account, checkout, Node directory and environment of the 4.3b scale agent.
agent_user='' agent_checkout='' agent_node='' agent_env=''
# Host layout options: an explicit flag wins, then /etc/capybara-isolation/host.env (written by
# state and engine, so later phases and rollbacks use the same layout), then the default.
data_root='' state_image='' state_size='' state_mount='' bridge_address='' slice_memory='' slice_cpu='' slice_tasks=''
host_env=$config_dir/host.env

usage() {
  cat <<'USAGE'
Usage: setup.sh COMMAND [options]

Read-only:
  precheck            Report what the host has and what is missing (exit 0 ready, 1 changes
                      needed, 2 blocked). Includes the reboot impact inventory.
  inventory [DIR]     Save a snapshot of units, mounts, routes, firewall rules, listening ports
                      and containers before a reboot (default /var/lib/capybara-isolation/inventory/TIME).
  compare DIR         Compare the host now with a saved snapshot, after the reboot.
  preflight           The host preflight of docs/deploy/README.md, the slice CPU weights, plus a
                      real sandbox probe (creates and removes one probe container on the
                      dedicated Engine; it must land in capybara-lanes.slice).

Changes (each idempotent; --dry-run prints every change without making it):
  cgroup-v2           Add systemd.unified_cgroup_hierarchy=1 to every kernel entry. Reboot yourself.
  engine              subuid/subgid, the socket group, the CPU-weighted slices (capybara.slice and
                      its kernel, data and lanes slices), the dedicated Engine.
  state               The size-bounded ext4 state filesystem and the guard's directories.
  runtime             Load the release's extension runtime on the dedicated Engine and probe it.
  compose             Check the PostgreSQL socket, install the overlays, stage the settings in
                      .env.isolation and start the guard and HAProxy. With --activate (in the
                      window) also write them into .env: the next up -d switches the serving roles.

Rollback (reverse order; see README.md):
  rollback-compose    Stop the guard and HAProxy, remove the overlays and the staged and .env settings.
  rollback-engine     Stop and remove the dedicated Engine (--purge also removes its data and user).
  rollback-state      Unmount the state filesystem (--purge also deletes the image).
  rollback-cgroup     Remove the cgroup v2 kernel argument. Reboot yourself.

Load harness Engine (a test Engine of packages/testing/src/isolation-load, not production):
  load-engine         Install the four CPU-weighted slices, set the Engine's cgroup-parent to
                      capybara-lanes.slice and run its unit in capybara-kernel.slice (a drop-in);
                      restarts the unit only when that changed and it runs no containers. Nothing
                      else: no dockerd, accounts, bridge, sysctl or mount. Needs the three
                      --engine-* options, naming one Engine that is neither the default nor
                      the production one (its unit's ExecStart must pass that config). With
                      the three --data-engine-* options, also sets the harness's test dockerd's
                      cgroup-parent to capybara-data.slice (same rules; its unit stays put).
  rollback-load-engine
                      Put back the Engine's daemon JSON and slice files as they were before,
                      remove the drop-in and the slices load-engine added (unless the
                      production Engine is installed); with --data-engine-*, also the test
                      dockerd's daemon JSON; refuses while the scale agent is installed.
  scale-agent         Install the isolation-load scale agent (4.3b) as a socket-activated unit:
                      a connection to its 0600 socket, owned by --agent-user, starts one instance
                      in capybara-kernel.slice as that account; closing it stops the agent. The
                      account gets no sudo or polkit grant. Needs the slices (load-engine first)
                      and --agent-user, --agent-checkout and --agent-node.
  rollback-scale-agent
                      Stop the socket and remove the scale agent's units, wrapper and environment.

Options:
  --dry-run                 Print the changes instead of making them.
  --compose-dir DIR         The Compose deployment directory (for example /opt/capybara).
  --pg-socket PATH          Host path of the upstream PostgreSQL socket (.s.PGSQL.PORT), below a
                            root-only 0700 directory. Its directory is bind-mounted read-only.
  --pg-container NAME       The container serving that socket: the password check runs psql in it.
  --bundled-postgres        Use the Compose file's postgres service; its socket is published in
                            /var/lib/capybara-isolation/postgres/socket.
  --runtime-digest SHA256   The reviewed capybara-extension-runtime image index digest.
  --version VERSION         The core release (default: CAPYBARA_VERSION in the Compose .env).
  --image-prefix PREFIX     Registry prefix (default: CAPYBARA_IMAGE_PREFIX, else ghcr.io/capybara-hq/).
  --image-source SOURCE     runtime: pull on the "dedicated" Engine (default) or pull on the
                            "default" Engine and load the verified image into the dedicated one.
  --release-dir DIR         A core checkout at the release tag (default: this script's checkout).
  --no-start                compose: do not start the guard and HAProxy.
  --activate                compose: also write the settings into .env, so the next
                            'docker compose up -d' switches the serving roles (the window).
  --data-root DIR           Dedicated Engine data root (default /var/lib/capybara-isolation/docker).
  --state-image FILE        State filesystem image (default /var/lib/capybara-isolation/state.ext4).
  --state-size SIZE         State filesystem size when created (default 4G).
  --state-mount DIR         State filesystem mount point (default /srv/capyiso).
  --bridge-address CIDR     Dedicated Engine bridge address (default 10.213.1.1/30).
  --slice-memory SIZE       MemoryMax of all sandboxes together (default 4G).
  --slice-cpu PERCENT       CPUQuota of all sandboxes together (default 200%).
  --slice-tasks N           TasksMax of all sandboxes together (default 4096).
  --purge                   rollback-engine / rollback-state: also delete data, image and account.
  --any-os                  Allow a systemd Linux outside the RHEL 8 family (CI uses Ubuntu).
  --engine-unit UNIT        load-engine: the harness Engine's service (capybara-load-@engine.service).
  --engine-config FILE      load-engine: its daemon JSON (/etc/capybara-load/engine.json).
  --engine-socket PATH      load-engine: its socket (/run/capybara-load-engine/socket/engine.sock).
  --agent-user USER         scale-agent: the load account the agent runs as (capybara-load); not
                            root, not in the docker, sudo, wheel or admin group.
  --agent-checkout DIR      scale-agent: the harness checkout at the run's commit, installed.
  --agent-node DIR          scale-agent: the directory holding the node binary (/opt/capybara-load/node/bin).
  --agent-env FILE          scale-agent: KEY=VALUE lines for the agent (the test Engine settings,
                            CAPYBARA_SCALE_SERVICE_ADDRESS on host 1); copied, never sourced.
  --data-engine-unit UNIT   load-engine: the harness's test dockerd (capybara-load-@docker.service).
  --data-engine-config FILE load-engine: its daemon JSON (/etc/capybara-load/docker.json).
  --data-engine-socket PATH load-engine: its socket (/run/capybara-load-docker/docker.sock).
USAGE
}

die() { printf 'isolation-host: %s\n' "$*" >&2; exit 1; }
need_arg() { [[ $# -ge 2 && -n $2 && $2 != -* ]] || die "$1 needs a value"; }

while (($#)); do
  case "$1" in
    --dry-run) dry_run=true ;;
    --any-os) any_os=true ;;
    --purge) purge=true ;;
    --no-start) start_proxy=false ;;
    --activate) activate=true ;;
    --bundled-postgres) bundled_postgres=true ;;
    --compose-dir) need_arg "$@"; compose_dir=$2; shift ;;
    --pg-socket) need_arg "$@"; pg_socket=$2; shift ;;
    --pg-container) need_arg "$@"; pg_container=$2; shift ;;
    --runtime-digest) need_arg "$@"; runtime_digest=${2#sha256:}; shift ;;
    --version) need_arg "$@"; version=$2; shift ;;
    --image-prefix) [[ $# -ge 2 ]] || die '--image-prefix needs a value'; image_prefix=$2; image_prefix_set=true; shift ;;
    --image-source) need_arg "$@"; image_source=$2; shift ;;
    --release-dir) need_arg "$@"; release_dir=$2; shift ;;
    --data-root) need_arg "$@"; data_root=$2; shift ;;
    --state-image) need_arg "$@"; state_image=$2; shift ;;
    --state-size) need_arg "$@"; state_size=$2; shift ;;
    --state-mount) need_arg "$@"; state_mount=$2; shift ;;
    --bridge-address) need_arg "$@"; bridge_address=$2; shift ;;
    --slice-memory) need_arg "$@"; slice_memory=$2; shift ;;
    --slice-cpu) need_arg "$@"; slice_cpu=$2; shift ;;
    --slice-tasks) need_arg "$@"; slice_tasks=$2; shift ;;
    --engine-unit) need_arg "$@"; load_unit=$2; shift ;;
    --engine-config) need_arg "$@"; load_config=$2; shift ;;
    --engine-socket) need_arg "$@"; load_socket=$2; shift ;;
    --agent-user) need_arg "$@"; agent_user=$2; shift ;;
    --agent-checkout) need_arg "$@"; agent_checkout=$2; shift ;;
    --agent-node) need_arg "$@"; agent_node=$2; shift ;;
    --agent-env) need_arg "$@"; agent_env=$2; shift ;;
    --data-engine-unit) need_arg "$@"; data_unit=$2; shift ;;
    --data-engine-config) need_arg "$@"; data_config=$2; shift ;;
    --data-engine-socket) need_arg "$@"; data_socket=$2; shift ;;
    -h|--help) usage; exit 0 ;;
    -*) die "Unknown option: $1" ;;
    *)
      if [[ -z $command ]]; then command=$1
      elif [[ $command == inventory || $command == compare ]] && [[ -z $inventory_dir ]]; then inventory_dir=$1
      else die "Unexpected argument: $1"
      fi ;;
  esac
  shift
done
[[ -n $command ]] || { usage; exit 2; }

# Read-only path overrides for precheck tests; mutating commands ignore them.
if [[ $command == precheck ]]; then
  if [[ -n ${CAPYBARA_ISOLATION_PRECHECK_CONFIG_DIR:-} ]]; then
    config_dir=$CAPYBARA_ISOLATION_PRECHECK_CONFIG_DIR
    daemon_config=$config_dir/daemon.json
    runtime_env=$config_dir/runtime.env
    host_env=$config_dir/host.env
  fi
  if [[ -n ${CAPYBARA_ISOLATION_PRECHECK_SOCKET:-} ]]; then
    engine_socket=$CAPYBARA_ISOLATION_PRECHECK_SOCKET
    engine_socket_dir=$(dirname "$engine_socket")
  fi
fi

# Fill unset layout options from host.env, then from the defaults.
recorded_data_root='' recorded_pg_socket=''
cli_data_root=$data_root
cli_slice_caps=$slice_memory$slice_cpu$slice_tasks
if [[ -r $host_env ]]; then
  while IFS='=' read -r key value; do
    case "$key" in
      DATA_ROOT) recorded_data_root=$value; data_root=${data_root:-$value} ;;
      STATE_IMAGE) state_image=${state_image:-$value} ;;
      STATE_SIZE) state_size=${state_size:-$value} ;;
      STATE_MOUNT) state_mount=${state_mount:-$value} ;;
      BRIDGE_ADDRESS) bridge_address=${bridge_address:-$value} ;;
      SLICE_MEMORY) slice_memory=${slice_memory:-$value} ;;
      SLICE_CPU) slice_cpu=${slice_cpu:-$value} ;;
      SLICE_TASKS) slice_tasks=${slice_tasks:-$value} ;;
    esac
  done <"$host_env"
fi
# The deployment recorded by compose, unless flags name one.
if [[ -r $config_dir/compose.env ]]; then
  while IFS='=' read -r key value; do
    case "$key" in
      COMPOSE_DIR) compose_dir=${compose_dir:-$value} ;;
      PG_SOCKET) [[ -n $pg_socket ]] || "$bundled_postgres" || recorded_pg_socket=$value ;;
      PG_CONTAINER) pg_container=${pg_container:-$value} ;;
      BUNDLED_POSTGRES) [[ -n $pg_socket ]] || [[ $value != true ]] || bundled_postgres=true ;;
    esac
  done <"$config_dir/compose.env"
  if ! "$bundled_postgres" && [[ -z $pg_socket ]]; then pg_socket=${recorded_pg_socket:-}; fi
fi
data_root=${data_root:-$lib_dir/docker}
state_image=${state_image:-$lib_dir/state.ext4}
state_size=${state_size:-4G}
state_mount=${state_mount:-/srv/capyiso}
bridge_address=${bridge_address:-10.213.1.1/30}
slice_memory=${slice_memory:-4G}
slice_cpu=${slice_cpu:-200%}
slice_tasks=${slice_tasks:-4096}

# Validate every value that reaches a generated file, so the files need no quoting.
[[ $data_root =~ ^/[A-Za-z0-9._/-]+$ && $data_root != *..* ]] || die '--data-root must be a plain absolute path.'
[[ $state_image =~ ^/[A-Za-z0-9._/-]+$ && $state_image != *..* ]] || die '--state-image must be a plain absolute path.'
# Socket paths under the state directory must stay short (108 bytes for a Unix socket path).
[[ $state_mount =~ ^/[A-Za-z0-9._/-]{1,31}$ && $state_mount != *..* && $state_mount != */ ]] ||
  die '--state-mount must be a short, plain absolute path without a trailing slash.'
[[ $state_size =~ ^[1-9][0-9]*[MG]$ ]] || die '--state-size must look like 512M or 4G.'
[[ $slice_memory =~ ^[1-9][0-9]*[MG]$ ]] || die '--slice-memory must look like 512M or 4G.'
[[ $slice_cpu =~ ^[1-9][0-9]*%$ ]] || die '--slice-cpu must look like 200%.'
[[ $slice_tasks =~ ^[1-9][0-9]*$ ]] || die '--slice-tasks must be a positive integer.'
[[ $image_source == dedicated || $image_source == default ]] || die '--image-source is dedicated or default.'
[[ -z $runtime_digest || $runtime_digest =~ ^[0-9a-f]{64}$ ]] || die '--runtime-digest must be a SHA-256 digest.'
[[ -z $version || $version =~ ^[0-9A-Za-z][0-9A-Za-z._-]*$ ]] || die '--version is not a valid image tag.'
[[ -z $image_prefix || $image_prefix =~ ^[A-Za-z0-9._:/-]+/$ ]] || die '--image-prefix must end with a slash.'
[[ -z $pg_socket || $pg_socket =~ ^/[A-Za-z0-9._/-]+/\.s\.PGSQL\.[1-9][0-9]{0,4}$ ]] ||
  die '--pg-socket must be an absolute path ending in .s.PGSQL.PORT.'
[[ -z $pg_container || $pg_container =~ ^[A-Za-z0-9][A-Za-z0-9_.-]*$ ]] || die '--pg-container is not a container name.'
if [[ -n $pg_socket ]] && "$bundled_postgres"; then die 'Use either --pg-socket or --bundled-postgres.'; fi
[[ $bridge_address =~ ^([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})/(2[4-9]|30)$ ]] ||
  die '--bridge-address must be an IPv4 address with a /24 to /30 prefix.'
for octet in "${BASH_REMATCH[@]:1:4}"; do ((octet <= 255)) || die '--bridge-address is not an IPv4 address.'; done
# The data root is deleted by rollback-engine --purge: it must be recognisably ours.
[[ $data_root == *capybara-isolation* || $data_root == *capyiso* ]] ||
  die '--data-root must contain capybara-isolation or capyiso in its path.'
if [[ $command == rollback-engine && -n $cli_data_root && -n $recorded_data_root && $cli_data_root != "$recorded_data_root" ]]; then
  die "--data-root differs from $recorded_data_root recorded in $host_env."
fi
# A load harness dockerd's three options (OPTION names them in messages): plain canonical paths
# that are neither the default nor the dedicated Engine's.
check_harness_names() { # option unit config socket
  local option=$1 unit=$2 config=$3 socket=$4 path
  [[ $unit =~ ^[A-Za-z0-9:_.@-]+\.service$ ]] ||
    die "$option-unit must be a service unit name such as capybara-load-@engine.service."
  # The dedicated Engine has engine and rollback-engine; the default Engine is never ours. The unit,
  # config and socket are also tied to each other and to the Engine that answers (check_harness_engine).
  case "$unit" in
    "$engine_service"|docker.service|containerd.service)
      die "$option-unit $unit is not a load harness Engine (use engine for the dedicated Engine; the default Engine is never changed)." ;;
  esac
  for path in "$daemon_config" /etc/docker/daemon.json; do
    [[ $config != "$(realpath -m -- "$path")" ]] ||
      die "$option-config $config is not a load harness Engine's (use engine for the dedicated Engine; the default Engine is never changed)."
  done
  for path in "$engine_socket" /run/capybara-isolation-engine/engine.sock /run/docker.sock /var/run/docker.sock; do
    [[ $socket != "$(realpath -m -- "$path")" ]] ||
      die "$option-socket $socket is not a load harness Engine's (use engine for the dedicated Engine; the default Engine is never changed)."
  done
  [[ $socket != /run/capybara-isolation-engine/* ]] ||
    die "$option-socket $socket is not a load harness Engine's (use engine for the dedicated Engine; the default Engine is never changed)."
}
if [[ $command == load-engine || $command == rollback-load-engine ]]; then
  [[ -n $load_unit && -n $load_config && -n $load_socket ]] ||
    die "$command needs --engine-unit, --engine-config and --engine-socket of the load harness's Engine."
  if [[ -n $data_unit$data_config$data_socket ]]; then
    [[ -n $data_unit && -n $data_config && -n $data_socket ]] ||
      die '--data-engine-unit, --data-engine-config and --data-engine-socket go together: they name the harness'"'"'s test dockerd.'
  fi
  for path in "$load_config" "$load_socket" ${data_unit:+"$data_config" "$data_socket"}; do
    [[ $path =~ ^/[A-Za-z0-9._/-]+$ ]] || die "--engine-config, --engine-socket and their --data-engine-* twins must be plain absolute paths: $path"
  done
  for path in "$load_config" ${data_unit:+"$data_config"}; do
    [[ ! -L $path ]] || die "Refusing a symlink at $path: name the file itself."
  done
  # Compare canonical paths: /etc/docker//daemon.json or /run/./docker.sock name the same files.
  load_config=$(realpath -m -- "$load_config") load_socket=$(realpath -m -- "$load_socket")
  check_harness_names --engine "$load_unit" "$load_config" "$load_socket"
  if [[ -n $data_unit ]]; then
    data_config=$(realpath -m -- "$data_config") data_socket=$(realpath -m -- "$data_socket")
    check_harness_names --data-engine "$data_unit" "$data_config" "$data_socket"
    # The test dockerd is the other instance: its containers go to the data slice, not the lanes'.
    [[ $data_unit != "$load_unit" ]] || die "--data-engine-unit and --engine-unit both name $load_unit: the test dockerd is its own unit."
    [[ $data_config != "$load_config" ]] || die "--data-engine-config and --engine-config both name $load_config: the test dockerd has its own config."
    [[ $data_socket != "$load_socket" ]] || die "--data-engine-socket and --engine-socket both name $load_socket: the test dockerd has its own socket."
  fi
fi
if [[ $command == scale-agent ]]; then
  [[ -n $agent_user && -n $agent_checkout && -n $agent_node ]] ||
    die 'scale-agent needs --agent-user, --agent-checkout and --agent-node.'
  [[ $agent_user =~ ^[a-z_][a-z0-9_-]{0,31}$ && $agent_user != root ]] || die '--agent-user must be a plain account name, not root.'
  for path in "$agent_checkout" "$agent_node" ${agent_env:+"$agent_env"}; do
    [[ $path =~ ^/[A-Za-z0-9._/-]+$ && $path != *..* && $path != */ ]] ||
      die "$path must be a plain absolute path without a trailing slash."
  done
fi
state_dir=$state_mount/state
# The published PostgreSQL socket directory sits under a root-only 0700 parent, off the
# size-bounded state filesystem: only bind mounts reach it.
pg_parent=$lib_dir/postgres
pg_dir=$pg_parent/socket
if "$bundled_postgres"; then pg_socket=$pg_dir/.s.PGSQL.5432; fi
compose_env=$config_dir/compose.env

# ---------------------------------------------------------------------------------------------
# Output and change helpers.

blocks=0 todos=0 warns=0 changes=0
section() { printf '\n== %s\n' "$*"; }
say() { printf '\n==> %s\n' "$*"; }
ok() { printf '  ok    %s\n' "$*"; }
info() { printf '  info  %s\n' "$*"; }
todo() { todos=$((todos + 1)); printf '  todo  %s\n' "$*"; }
warn() { warns=$((warns + 1)); printf '  warn  %s\n' "$*"; }
block() { blocks=$((blocks + 1)); printf '  BLOCK %s\n' "$*"; }
indent() { sed 's/^/        /'; }
has() { command -v "$1" >/dev/null 2>&1; }
shell_quote() {
  local out='' arg
  for arg in "$@"; do out+="${out:+ }$(printf '%q' "$arg")"; done
  printf '%s' "$out"
}

# Run a change, or print it under --dry-run. Both count it in changes.
run() {
  changes=$((changes + 1))
  if "$dry_run"; then
    printf '  would run: %s\n' "$(shell_quote "$@")"
  else
    printf '  + %s\n' "$(shell_quote "$@")"
    "$@"
  fi
}

# Write CONTENT to TARGET with MODE if it differs. Sets file_changed.
file_changed=false
put_file() {
  local target=$1 mode=$2 content=$3 tmp
  file_changed=false
  [[ ! -L $target ]] || die "Refusing a symlink at $target."
  if [[ -f $target && -r $target ]] && [[ $(<"$target") == "$content" ]]; then
    if [[ $(stat -c '%a' "$target") != "${mode#0}" ]]; then run chmod "$mode" "$target"; fi
    return 0
  fi
  file_changed=true
  changes=$((changes + 1))
  if "$dry_run"; then
    printf '  would write %s (mode %s):\n' "$target" "$mode"
    if [[ -f $target && -r $target ]] && has diff; then
      diff -u --label "$target" --label "$target (new)" "$target" <(printf '%s\n' "$content") | indent || true
    else
      printf '%s\n' "$content" | indent
    fi
    return 0
  fi
  printf '  + write %s (mode %s)\n' "$target" "$mode"
  tmp=$(mktemp "$(dirname "$target")/.$(basename "$target").XXXXXX")
  printf '%s\n' "$content" >"$tmp"
  chmod "$mode" "$tmp"
  mv -f "$tmp" "$target"
}

removed=false
remove_file() {
  if [[ -e $1 || -L $1 ]]; then run rm -f -- "$1"; removed=true; fi
}

require_root() {
  "$dry_run" && return 0
  [[ $EUID -eq 0 ]] || die "Run $command as root (sudo bash $0 $command ...)."
}

take_lock() {
  "$dry_run" && return 0
  mkdir -p /run/lock
  exec 9>/run/lock/capybara-isolation-host.lock
  flock -n 9 || die 'Another setup.sh run holds the host lock.'
}

# A real run stops here; a dry run reports it and keeps listing the plan.
stops=0
precondition() {
  if "$dry_run"; then
    stops=$((stops + 1))
    printf '  STOP  a real run stops here: %s\n' "$*"
  else
    die "$*"
  fi
}

finish_changes() {
  if "$dry_run"; then
    printf '\nDry run: %d change(s) listed above; nothing was changed.\n' "$changes"
    if ((stops)); then
      printf '%d precondition(s) would stop a real run now (STOP lines above).\n' "$stops"
      exit 2
    fi
  fi
}

# Create a directory we own with an exact owner and mode.
ensure_dir() { # path mode owner group
  local path=$1 mode=$2 owner=$3 group=$4
  [[ ! -L $path ]] || die "Refusing a symlink at $path."
  if [[ $(owner_mode "$path" || true) != "$owner:$group ${mode#0}" ]]; then
    run install -d -m "$mode" -o "$owner" -g "$group" "$path"
  fi
}
# Create a parent directory if it is missing; never change an existing one.
ensure_parent() {
  [[ -d $1 ]] || run install -d -m 0755 "$1"
}

# The default locations live in our own /var/lib/capybara-isolation; custom ones keep their parents.
ensure_lib_parent() {
  if [[ $(dirname "$1") == "$lib_dir" ]]; then ensure_dir "$lib_dir" 0755 0 0; else ensure_parent "$(dirname "$1")"; fi
}

write_host_env() {
  ensure_dir "$config_dir" 0755 0 0
  put_file "$host_env" 0644 "# Managed by docker/isolation-host/setup.sh: the host layout every phase uses.
DATA_ROOT=$data_root
STATE_IMAGE=$state_image
STATE_SIZE=$state_size
STATE_MOUNT=$state_mount
BRIDGE_ADDRESS=$bridge_address
SLICE_MEMORY=$slice_memory
SLICE_CPU=$slice_cpu
SLICE_TASKS=$slice_tasks"
}

# ---------------------------------------------------------------------------------------------
# Host facts.

os_id='' os_like='' os_version='' os_name=''
read_os() {
  if [[ -r /etc/os-release ]]; then
    # shellcheck source=/dev/null
    os_id=$(. /etc/os-release && printf '%s' "${ID:-}")
    # shellcheck source=/dev/null
    os_like=$(. /etc/os-release && printf '%s' "${ID_LIKE:-}")
    # shellcheck source=/dev/null
    os_version=$(. /etc/os-release && printf '%s' "${VERSION_ID:-}")
    # shellcheck source=/dev/null
    os_name=$(. /etc/os-release && printf '%s' "${PRETTY_NAME:-$os_id}")
  fi
}
is_rhel8() {
  [[ " $os_id $os_like " =~ \ (rhel|centos|anolis|rocky|almalinux)\  ]] && [[ ${os_version%%.*} == 8 ]]
}
os_supported() { is_rhel8 || "$any_os"; }

cgroup_fs() { stat -fc '%T' /sys/fs/cgroup 2>/dev/null || printf 'unknown'; }
is_cgroup2() { [[ $(cgroup_fs) == cgroup2fs ]]; }
cgroup_controllers() { cat /sys/fs/cgroup/cgroup.controllers 2>/dev/null || true; }
has_controllers() {
  local available controller
  available=" $(cgroup_controllers) "
  for controller in cpu memory pids; do [[ $available == *" $controller "* ]] || return 1; done
}
kernel_config() {
  local file
  file="/boot/config-$(uname -r)"
  if [[ -r $file ]]; then cat "$file"; elif [[ -r /proc/config.gz ]] && has zcat; then zcat /proc/config.gz; fi
}
selinux_mode() {
  if has getenforce; then getenforce 2>/dev/null || printf 'Unknown'
  elif [[ -r /sys/fs/selinux/enforce ]]; then
    [[ $(</sys/fs/selinux/enforce) == 1 ]] && printf 'Enforcing' || printf 'Permissive'
  else printf 'Disabled'; fi
}
userns_max() { cat /proc/sys/user/max_user_namespaces 2>/dev/null || printf 'unknown'; }

docker_default() { env -i HOME="${HOME:-/root}" PATH="$PATH" docker --host unix:///run/docker.sock "$@"; }
docker_isolated() { env -i HOME="${HOME:-/root}" PATH="$PATH" docker --host "unix://$engine_socket" "$@"; }
engine_api() { curl --noproxy '*' -fsS --max-time 5 --unix-socket "$engine_socket" "http://localhost/v1.44$1"; }
default_engine_up() { has docker && docker_default info --format '{{.ID}}' >/dev/null 2>&1; }
engine_active() { systemctl is-active --quiet "$engine_service" 2>/dev/null; }

group_gid() { { getent group "$1" 2>/dev/null || true; } | cut -d: -f3; }
has_subids() {
  [[ -r $1 ]] && awk -F: -v n="$remap_user" '$1 == n && $2 > 0 && $3 >= 65536 { ok = 1 } END { exit !ok }' "$1"
}
# The next free 65536-aligned range above every allocated subordinate ID and host UID/GID.
next_subid_range() {
  local files=() file
  for file in /etc/subuid /etc/subgid /etc/passwd /etc/group; do [[ -r $file ]] && files+=("$file"); done
  awk -F: '
    FILENAME ~ /sub[ug]id$/ { if (NF >= 3) { e = $2 + $3; if (e > max) max = e }; next }
    $3 != 65534 && $3 < 4000000000 { if ($3 + 1 > max) max = $3 + 1 }
    END { if (max < 165536) max = 165536; s = int((max + 65535) / 65536) * 65536; print s "-" s + 65535 }
  ' "${files[@]}"
}

ip_to_int() { local IFS=.; local a b c d; read -r a b c d <<<"$1"; printf '%d' $(((a << 24) | (b << 16) | (c << 8) | d)); }
bridge_ip=${bridge_address%/*}
bridge_prefix=${bridge_address#*/}
bridge_size=$((1 << (32 - bridge_prefix)))
bridge_net=$(($(ip_to_int "$bridge_ip") & ~(bridge_size - 1) & 0xffffffff))
# Print host routes and addresses that overlap the dedicated bridge, other than the bridge itself.
bridge_overlaps() {
  local dest dev n p s
  has ip || return 0
  while read -r dest dev; do
    [[ -z $dest || $dest == default || $dev == "$bridge" ]] && continue
    [[ $dest =~ ^[0-9.]+(/[0-9]+)?$ ]] || continue
    [[ $dest == */* ]] || dest="$dest/32"
    p=${dest#*/}
    s=$((1 << (32 - p)))
    n=$(($(ip_to_int "${dest%/*}") & ~(s - 1) & 0xffffffff))
    if ((n < bridge_net + bridge_size && bridge_net < n + s)); then printf '%s on %s\n' "$dest" "${dev:-?}"; fi
  done < <(
    ip -4 route show table all 2>/dev/null | awk '{
      d = $1; if (d ~ /^(unicast|local|broadcast|multicast|anycast|unreachable|blackhole|prohibit|throw|nat)$/) d = $2
      dev = ""; for (i = 1; i < NF; i++) if ($i == "dev") dev = $(i + 1); print d, dev }'
    ip -4 -o addr show 2>/dev/null | awk '{ print $4, $2 }'
  )
}

mount_unit=
state_mount_unit() {
  if [[ -z $mount_unit ]]; then
    if has systemd-escape; then mount_unit=$(systemd-escape --path --suffix=mount "$state_mount")
    else mount_unit="$(printf '%s' "${state_mount#/}" | sed 's/-/\\x2d/g; s#/#-#g').mount"; fi
  fi
  printf '%s' "$mount_unit"
}
loop_backing() {
  local source
  source=$(findmnt -n -M "$state_mount" -o SOURCE 2>/dev/null) || return 1
  [[ $source == /dev/loop* ]] || return 1
  losetup -l -n -O BACK-FILE "$source" 2>/dev/null | sed 's/[[:space:]]*$//'
}
owner_mode() { stat -c '%u:%g %a' "$1" 2>/dev/null; }

# ---------------------------------------------------------------------------------------------
# Rendered files. Every value was validated above.

render_daemon_json() {
  cat <<JSON
{
  "hosts": ["unix://$engine_socket"],
  "group": "$engine_group",
  "data-root": "$data_root",
  "exec-root": "/run/capybara-isolation-engine/exec",
  "pidfile": "/run/capybara-isolation-engine/dockerd.pid",
  "userns-remap": "$remap_user",
  "containerd": "/run/containerd/containerd.sock",
  "containerd-namespace": "capyiso",
  "containerd-plugins-namespace": "capyiso-plugins",
  "exec-opts": ["native.cgroupdriver=systemd"],
  "cgroup-parent": "$slice",
  "bridge": "$bridge",
  "iptables": false,
  "ip6tables": false,
  "ip-forward": false,
  "ip-masq": false
}
JSON
}

render_unit() {
  cat <<UNIT
# Managed by docker/isolation-host/setup.sh.
[Unit]
Description=Capybara dedicated extension sandbox Docker Engine
Documentation=https://github.com/capybara-hq/core/blob/main/docker/isolation-host/README.md
# The host's containerd, under its own namespaces. Start before the default Engine, so the
# guard it restores at boot finds this socket.
After=network-online.target containerd.service
Wants=network-online.target containerd.service
Before=docker.service
RequiresMountsFor=$data_root $state_mount

[Service]
Type=notify
# Its own bridge, never docker0. The Engine adds no iptables rules and no forwarding or masquerade.
ExecStartPre=/bin/sh -ec '/usr/sbin/ip link show dev $bridge >/dev/null 2>&1 || /usr/sbin/ip link add name $bridge type bridge; /usr/bin/test -d /sys/class/net/$bridge/bridge'
ExecStartPre=/usr/sbin/ip address replace $bridge_address dev $bridge
ExecStartPre=/usr/sbin/ip link set dev $bridge up
ExecStartPre=/usr/bin/install -d -m 0750 -o 0 -g $engine_group $engine_socket_dir
ExecStart=/usr/bin/dockerd --config-file=$daemon_config
RuntimeDirectory=capybara-isolation-engine
RuntimeDirectoryPreserve=yes
# Lane traffic (create, start, attach streams) passes through this dockerd: it weighs with the
# kernel, not with system.slice (#1519). The host containerd and its shims stay in system.slice.
Slice=$kernel_slice
Delegate=yes
KillMode=process
Restart=on-failure
LimitNOFILE=1048576
TasksMax=infinity

[Install]
WantedBy=multi-user.target
UNIT
}

render_slice() {
  cat <<SLICE
# Managed by docker/isolation-host/setup.sh. Caps all extension sandboxes together; inside
# $top_slice they weigh less than the kernel ($kernel_slice) and its data services.
[Unit]
Description=Capybara isolated extension sandboxes
Documentation=https://github.com/capybara-hq/core/blob/main/docker/isolation-host/README.md
Before=slices.target

[Slice]
CPUWeight=$lanes_weight
MemoryAccounting=yes
MemoryMax=$slice_memory
CPUAccounting=yes
CPUQuota=$slice_cpu
TasksAccounting=yes
TasksMax=$slice_tasks
SLICE
}

# A CPU-weighted slice without caps: capybara.slice, capybara-kernel.slice, capybara-data.slice.
render_weight_slice() { # unit weight
  local description
  case "$1" in
    "$top_slice") description="Capybara: the kernel, its data services and the extension sandboxes" ;;
    "$kernel_slice") description="Capybara kernel roles, the Engine guard and HAProxy" ;;
    "$data_slice") description="Capybara PostgreSQL and Valkey on this host" ;;
  esac
  cat <<SLICE
# Managed by docker/isolation-host/setup.sh. CPU weight only, no caps (README.md, CPU weights).
[Unit]
Description=$description
Documentation=https://github.com/capybara-hq/core/blob/main/docker/isolation-host/README.md
Before=slices.target

[Slice]
CPUAccounting=yes
CPUWeight=$2
SLICE
}

# The cgroup v2 path of a slice below /sys/fs/cgroup: systemd nests capybara-X.slice in capybara.slice.
slice_cgroup() {
  if [[ $1 == "$top_slice" ]]; then printf '%s' "$top_slice"; else printf '%s/%s' "$top_slice" "$1"; fi
}

# Whether every managed slice file matches this script's.
slices_match() {
  local entry
  [[ -r $slice_file && $(<"$slice_file") == "$(render_slice)" ]] || return 1
  for entry in $weight_slices; do
    [[ -r /etc/systemd/system/${entry%%:*} &&
      $(<"/etc/systemd/system/${entry%%:*}") == "$(render_weight_slice "${entry%%:*}" "${entry##*:}")" ]] || return 1
  done
}

# Report each slice's CPU weight as systemd holds it and, where the cgroup exists, as the kernel
# applies it. A slice with no members yet has no cgroup; systemd creates it with the weight.
check_slice_weights() {
  local entry unit want weight file
  for entry in $weight_slices "$slice:$lanes_weight"; do
    unit=${entry%%:*} want=${entry##*:}
    weight=$(systemctl show "$unit" -p CPUWeight --value 2>/dev/null || true)
    if [[ $weight != "$want" ]]; then
      block "$unit has CPUWeight=${weight:-unknown}, expected $want: run engine to install the slices"
      continue
    fi
    file=/sys/fs/cgroup/$(slice_cgroup "$unit")/cpu.weight
    if [[ -r $file ]] && [[ $(<"$file") != "$want" ]]; then
      block "$file is $(<"$file"), expected $want: run engine to apply the slice weights"
      continue
    fi
    ok "$unit CPUWeight=$want"
  done
}

# Write the four slice units (engine and load-engine). Sets slices_changed, and for apply_slices
# the weight slices and whether the lanes slice changed.
slices_changed=false lanes_changed=false changed_weights=()
write_slices() {
  local entry unit
  slices_changed=false lanes_changed=false changed_weights=()
  for entry in $weight_slices; do
    unit=${entry%%:*}
    put_file "/etc/systemd/system/$unit" 0644 "$(render_weight_slice "$unit" "${entry##*:}")"
    if "$file_changed"; then slices_changed=true; changed_weights+=("$entry"); fi
  done
  put_file "$slice_file" 0644 "$(render_slice)"
  if "$file_changed"; then slices_changed=true; lanes_changed=true; fi
}

# After write_slices and a daemon-reload: apply new weights and caps to running slices without
# stopping what runs in them, then start every slice.
apply_slices() {
  local entry unit
  for entry in "${changed_weights[@]}"; do
    unit=${entry%%:*}
    if systemctl is-active --quiet "$unit" 2>/dev/null; then
      run systemctl set-property --runtime "$unit" "CPUWeight=${entry##*:}"
    fi
  done
  if "$lanes_changed" && systemctl is-active --quiet "$slice" 2>/dev/null; then
    run systemctl set-property --runtime "$slice" "CPUWeight=$lanes_weight" "MemoryMax=$slice_memory" "CPUQuota=$slice_cpu" "TasksMax=$slice_tasks"
  fi
  # Slices start on demand when a unit or container joins them; start them now so their weights
  # are in place (and visible to preflight) before anything runs there.
  for unit in "$top_slice" "$kernel_slice" "$data_slice" "$slice"; do
    systemctl is-active --quiet "$unit" 2>/dev/null || run systemctl start "$unit"
  done
}

render_mount() {
  cat <<MOUNT
# Managed by docker/isolation-host/setup.sh. WantedBy keeps a failed mount from stopping boot;
# the dedicated Engine requires it and the guard's bind source is missing without it.
[Unit]
Description=Capybara isolated extension state filesystem
Documentation=https://github.com/capybara-hq/core/blob/main/docker/isolation-host/README.md
RequiresMountsFor=$(dirname "$state_image")

[Mount]
What=$state_image
Where=$state_mount
Type=ext4
Options=loop,nodev,nosuid

[Install]
WantedBy=local-fs.target
MOUNT
}

# ---------------------------------------------------------------------------------------------
# Compose helpers.

env_file() { printf '%s/.env' "$compose_dir"; }
# The last value of a non-secret key in the Compose .env, without its quotes.
env_value() {
  [[ -r $(env_file) ]] || return 0
  awk -v k="$1" '
    { line = $0; sub(/^export[ \t]+/, "", line) }
    index(line, k "=") == 1 { v = substr(line, length(k) + 2); found = 1 }
    END { if (found) { gsub(/^["'\'']|["'\'']$/, "", v); print v } }' "$(env_file)"
}
env_has() { [[ -r $(env_file) ]] && grep -Eq "^(export[[:space:]]+)?$1=" "$(env_file)"; }
env_without_block() {
  awk -v b="$env_begin" -v e="$env_end" 'index($0, b) == 1 { skip = 1 } !skip { print } index($0, e) == 1 { skip = 0 }' "$(env_file)"
}
env_block_present() { [[ -r $(env_file) ]] && grep -qF "$env_begin" "$(env_file)"; }
compose() {
  (cd "$compose_dir" && env -i HOME="${HOME:-/root}" PATH="$PATH" docker --host unix:///run/docker.sock compose "$@")
}
# The Compose project name, without jq.
compose_project() { compose config 2>/dev/null | sed -n 's/^name: *//p' | head -n 1; }
compose_version_ok() {
  local v
  v=$(docker_default compose version --short 2>/dev/null) || return 1
  v=${v#v}
  local major=${v%%.*} rest=${v#*.}
  local minor=${rest%%.*}
  [[ $major =~ ^[0-9]+$ && $minor =~ ^[0-9]+$ ]] || return 1
  ((major > 2 || (major == 2 && minor >= 23)))
}

resolve_release_dir() {
  if [[ -z $release_dir ]]; then
    release_dir=$(cd "$script_dir/../.." && pwd -P)
  fi
  [[ -f $release_dir/docker/compose.extension-isolation.yaml && -f $release_dir/docker/extension-engine-proxy/haproxy.cfg &&
    -f $release_dir/docker/isolation-host/compose.isolation-host.yaml ]] ||
    die "$release_dir is not a core checkout with the isolation overlays (use --release-dir)."
}
release_version() {
  local dir=${1:-$release_dir}
  # shellcheck disable=SC2016 # a literal ${CAPYBARA_VERSION:-...} in compose.yaml
  sed -n 's/.*capybara-api:\${CAPYBARA_VERSION:-\([^}]*\)}.*/\1/p' "$dir/docker/compose.yaml" | head -n 1
}
resolve_version() {
  if [[ -z $version && -n $compose_dir ]]; then version=$(env_value CAPYBARA_VERSION); fi
  if [[ -z $version && -n $compose_dir && -r $compose_dir/compose.yaml ]]; then
    # shellcheck disable=SC2016 # a literal ${CAPYBARA_VERSION:-...} in compose.yaml
    version=$(sed -n 's/.*capybara-api:\${CAPYBARA_VERSION:-\([^}]*\)}.*/\1/p' "$compose_dir/compose.yaml" | head -n 1)
  fi
  [[ -n $version ]] || die 'Pass --version or --compose-dir with CAPYBARA_VERSION in its .env.'
  [[ $version =~ ^[0-9A-Za-z][0-9A-Za-z._-]*$ ]] || die "Invalid release version: $version"
}
resolve_image_prefix() {
  "$image_prefix_set" && return 0
  if [[ -n $compose_dir ]] && env_has CAPYBARA_IMAGE_PREFIX; then
    image_prefix=$(env_value CAPYBARA_IMAGE_PREFIX)
  else
    image_prefix=ghcr.io/capybara-hq/
  fi
}
runtime_value() { if [[ -r $runtime_env ]]; then sed -n "s/^$1=//p" "$runtime_env" | tail -n 1; fi; }

# ---------------------------------------------------------------------------------------------
# precheck: read-only.

check_host() {
  section 'Host'
  read_os
  if is_rhel8; then ok "$os_name ($os_id $os_version)"
  elif "$any_os"; then warn "$os_name is outside the RHEL 8 family; --any-os accepts it untested"
  else block "${os_name:-Unknown OS}: this script supports the RHEL 8 family (Anolis OS 8, Rocky 8, Alma 8)"; fi
  info "kernel $(uname -r), $(uname -m)"
  if [[ -d /run/systemd/system ]]; then ok "booted with systemd $(systemctl --version 2>/dev/null | awk 'NR == 1 { print $2 }')"
  else block 'not booted with systemd (a container cannot host the dedicated Engine)'; fi
  [[ $EUID -eq 0 ]] || warn 'not running as root: some checks cannot read their files'
  local tool missing=()
  for tool in jq curl findmnt losetup mkfs.ext4 flock ip ss diff; do has "$tool" || missing+=("$tool"); done
  if ((${#missing[@]})); then todo "install ${missing[*]} (engine installs jq, curl, e2fsprogs, util-linux, iproute, diffutils)"
  else ok 'tools: jq curl findmnt losetup mkfs.ext4 flock ip ss diff'; fi
}

check_cgroup() {
  section 'cgroup v2'
  local fs cmdline config option missing=() rt
  fs=$(cgroup_fs)
  cmdline=$(cat /proc/cmdline 2>/dev/null || true)
  config=$(kernel_config)
  if [[ -n $config ]]; then
    for option in CGROUPS MEMCG CGROUP_SCHED FAIR_GROUP_SCHED CFS_BANDWIDTH CGROUP_PIDS \
      CGROUP_BPF CGROUP_DEVICE USER_NS PID_NS NET_NS SECCOMP SECCOMP_FILTER OVERLAY_FS BLK_DEV_LOOP EXT4_FS; do
      grep -Eq "^CONFIG_$option=(y|m)$" <<<"$config" || missing+=("$option")
    done
    # Swap accounting: CONFIG_MEMCG_SWAP on 4.18 (Linux 6.1 folded it into MEMCG with SWAP).
    if grep -q '^# CONFIG_MEMCG_SWAP is not set' <<<"$config" || ! grep -q '^CONFIG_SWAP=y' <<<"$config"; then
      missing+=(MEMCG_SWAP)
    fi
    if ((${#missing[@]})); then block "kernel config lacks: ${missing[*]}"
    else ok 'kernel config: memcg (+swap), CFS bandwidth, pids, cgroup BPF devices, user namespaces, seccomp filter, overlay, loop, ext4'; fi
    if grep -q '^CONFIG_RT_GROUP_SCHED=y' <<<"$config"; then
      # Kernel threads (kthreadd and its children) always stay in the root cgroup; only user space counts.
      rt=$(ps -eo pid=,ppid=,cls=,comm= 2>/dev/null |
        awk '$1 != 2 && $2 != 2 && ($3 == "FF" || $3 == "RR") { printf "%s(%s) ", $4, $1 }')
      if [[ -n $rt ]]; then warn "CONFIG_RT_GROUP_SCHED=y and real-time processes run: $rt- cgroup v2 cannot enable the cpu controller below them; move them to the root cgroup or check after the reboot"; fi
    fi
  else
    warn "cannot read the kernel config (/boot/config-$(uname -r))"
  fi
  case "$fs" in
    cgroup2fs)
      ok 'cgroup v2 (unified) is mounted at /sys/fs/cgroup'
      if has_controllers; then ok "controllers: $(cgroup_controllers)"
      else block "cgroup v2 lacks cpu, memory or pids: $(cgroup_controllers)"; fi
      [[ " $(cgroup_controllers) " == *" cpuset "* ]] ||
        info 'no cpuset controller on this kernel (cpuset arrived in cgroup v2 with Linux 5.0); sandboxes do not use it'
      ;;
    tmpfs)
      if [[ " $cmdline " == *" $cgroup_arg "* ]]; then todo 'booted with cgroup v1 although the kernel argument is present: check /proc/cmdline'
      elif grubby_configured; then todo 'cgroup v1 now; the kernel argument is set: reboot to switch'
      else todo "cgroup v1 (legacy/hybrid) now: run cgroup-v2, then reboot"; fi
      ;;
    *) block "unknown cgroup filesystem at /sys/fs/cgroup: $fs" ;;
  esac
  if [[ -r $grub_defaults ]] && [[ $fs == cgroup2fs || $(grubby_configured && echo yes) == yes ]] &&
    [[ $(grep -E '^GRUB_CMDLINE_LINUX=' "$grub_defaults" || true) != *"$cgroup_arg"* ]]; then
    warn "$grub_defaults lacks $cgroup_arg: a later grub2-mkconfig would boot cgroup v1 again (cgroup-v2 adds it)"
  fi
  if [[ " $cmdline " == *" systemd.unified_cgroup_hierarchy=0 "* ]]; then warn 'the running kernel was booted with systemd.unified_cgroup_hierarchy=0'; fi
  if has grubby && [[ $EUID -eq 0 ]]; then
    local default_kernel
    default_kernel=$(grubby --default-kernel 2>/dev/null || true)
    if [[ -n $default_kernel && $default_kernel != */vmlinuz-"$(uname -r)" ]]; then
      warn "the next boot uses $default_kernel, not the running $(uname -r): the reboot also changes the kernel"
    else
      info "the next boot keeps kernel $(uname -r)"
    fi
  fi
  local unit
  for unit in cgconfig.service cgred.service; do
    if systemctl is-enabled --quiet "$unit" 2>/dev/null; then warn "$unit is enabled: libcgroup rules assume cgroup v1"; fi
  done
  local aegis_cgroups=false
  if [[ $fs == tmpfs ]]; then
    local controller dirs
    for controller in cpu,cpuacct memory pids blkio cpuset; do
      [[ -d /sys/fs/cgroup/$controller ]] || continue
      dirs=$(find "/sys/fs/cgroup/$controller" -mindepth 1 -maxdepth 1 -type d \
        ! -name system.slice ! -name user.slice ! -name init.scope ! -name machine.slice ! -name docker \
        -printf '%f ' 2>/dev/null || true)
      [[ -z $dirs ]] || warn "cgroup v1 groups created outside systemd under $controller: $dirs- their owner (often a cloud agent) must work on v2"
      [[ $dirs != *aegis* ]] || aegis_cgroups=true
    done
  fi
  aegis_note "$aegis_cgroups"
}

# Called after the v1 scan; prints once.
aegis_note() {
  if "${1:-false}" || pgrep -x AliYunDun >/dev/null 2>&1 || [[ -d /usr/local/aegis ]]; then
    info 'the Alibaba Cloud Security Center agent (AliYunDun, /usr/local/aegis) runs here and caps its own memory through a cgroup (aegisRtap0); check it after the reboot as README.md describes'
  fi
}

grubby_configured() {
  has grubby && [[ $EUID -eq 0 ]] || return 1
  local args
  args=$(grubby --info=ALL 2>/dev/null | sed -n 's/^args=//p' || true)
  [[ -n $args ]] || return 1
  ! grep -qvF "$cgroup_arg" <<<"$args"
}

check_security() {
  section 'Namespaces and SELinux'
  local max mode
  max=$(userns_max)
  if [[ $max =~ ^[0-9]+$ ]] && ((max > 0)); then ok "user.max_user_namespaces = $max"
  elif [[ $max == 0 ]]; then todo "user.max_user_namespaces = 0: engine writes $sysctl_file"
  else warn "cannot read user.max_user_namespaces"; fi
  mode=$(selinux_mode)
  case "$mode" in
    Disabled) ok 'SELinux disabled' ;;
    Permissive) warn 'SELinux permissive: denials are logged, not enforced; this setup is not validated under enforcing' ;;
    Enforcing) block 'SELinux enforcing: this setup is not validated under enforcing SELinux (labels for the data root, loop filesystem and binds)' ;;
    *) warn "SELinux state: $mode" ;;
  esac
}

default_id=
check_docker() {
  section 'Default Docker Engine (unchanged by this script)'
  if ! has docker; then block 'docker CLI not found'; return; fi
  if ! has dockerd || [[ ! -x /usr/bin/dockerd ]]; then block '/usr/bin/dockerd not found'; fi
  has containerd || block 'containerd not found (the dedicated Engine starts its own containerd)'
  # Go templates, not jq: precheck must work on a host without jq.
  local summary security cgroup_version
  if ! summary=$(docker_default info --format 'Docker {{.ServerVersion}}, cgroup v{{.CgroupVersion}} driver {{.CgroupDriver}}, root {{.DockerRootDir}}, storage {{.Driver}}, {{.ContainersRunning}} running / {{.Containers}} containers' 2>/dev/null); then
    block 'the default Engine at /run/docker.sock does not answer'; return
  fi
  info "$summary"
  default_id=$(docker_default info --format '{{.ID}}' 2>/dev/null || true)
  cgroup_version=$(docker_default info --format '{{.CgroupVersion}}' 2>/dev/null || true)
  # compose.isolation-host.yaml names slices as cgroup parents: with cgroupfs they would become
  # plain directories at the root, outside capybara.slice and its weights.
  local cgroup_driver
  cgroup_driver=$(docker_default info --format '{{.CgroupDriver}}' 2>/dev/null || true)
  if [[ $cgroup_version == 2 && $cgroup_driver != systemd ]]; then
    block "the default Engine uses the ${cgroup_driver:-unknown} cgroup driver; the CPU weight slices need systemd: set \"exec-opts\": [\"native.cgroupdriver=systemd\"] in /etc/docker/daemon.json and restart docker.service in a window (README.md, CPU weights)"
  fi
  security=$'\n'$(docker_default info --format '{{range .SecurityOptions}}{{println .}}{{end}}' 2>/dev/null || true)
  if [[ $security == *$'\n'name=userns* || $security == *$'\n'name=rootless* ]]; then
    block 'the default Engine uses userns-remap or rootless; the guard needs host UIDs'
  else ok 'the default Engine uses host UIDs (the guard runs there as UID 10002)'; fi
  if [[ $security == *$'\n'name=seccomp,profile=builtin* ]]; then ok 'built-in seccomp is available'
  else block 'Docker has no built-in seccomp profile'; fi
  local proxy mirrors
  proxy=$(docker_default info --format '{{.HTTPProxy}}{{.HTTPSProxy}}' 2>/dev/null || true)
  [[ -z $proxy ]] || info "the default Engine pulls through a proxy (the dedicated Engine does not inherit it; runtime --image-source default reuses it)"
  mirrors=$(docker_default info --format '{{range .RegistryConfig.Mirrors}}{{.}} {{end}}' 2>/dev/null || true)
  [[ -z $mirrors ]] || info "registry mirrors on the default Engine: $mirrors"
  if [[ -r /etc/docker/daemon.json ]] && ! has jq; then
    info '/etc/docker/daemon.json not read: jq is missing (dnf -y install jq)'
  elif [[ -r /etc/docker/daemon.json ]]; then
    local driver
    driver=$(jq -r '(."exec-opts" // [])[] | select(startswith("native.cgroupdriver=")) | sub("native.cgroupdriver="; "")' /etc/docker/daemon.json 2>/dev/null || true)
    if [[ -n $driver && $driver != systemd ]]; then
      block "/etc/docker/daemon.json pins the cgroup driver to $driver; the CPU weight slices need systemd: change it to native.cgroupdriver=systemd and restart docker.service in a window (README.md, CPU weights)"
    elif [[ -n $driver ]]; then info "/etc/docker/daemon.json pins the cgroup driver to $driver"
    elif [[ $cgroup_version == 1 ]]; then
      info 'the default Engine uses cgroupfs on v1 and switches to the systemd driver on v2 (see the reboot checklist)'
    fi
    local parent
    parent=$(jq -r '."cgroup-parent" // empty' /etc/docker/daemon.json 2>/dev/null || true)
    if [[ -n $parent && $parent != *.slice ]]; then
      warn "/etc/docker/daemon.json sets cgroup-parent $parent; with the systemd driver on cgroup v2 it must be a NAME.slice or containers fail to start"
    fi
    if jq -e '."default-address-pools" // empty' /etc/docker/daemon.json >/dev/null 2>&1; then
      info "custom default-address-pools: $(jq -c '."default-address-pools"' /etc/docker/daemon.json) (keep $bridge_address outside them)"
    fi
  fi
}

check_engine() {
  section 'Dedicated Engine'
  local gid
  gid=$(group_gid "$engine_group")
  if [[ -n $gid ]]; then ok "group $engine_group (GID $gid)"; else todo "create the system group $engine_group"; fi
  if id "$remap_user" >/dev/null 2>&1; then ok "remap account $remap_user"; else todo "create the locked system account $remap_user"; fi
  local file
  for file in /etc/subuid /etc/subgid; do
    if has_subids "$file"; then ok "$file: $(awk -F: -v n="$remap_user" '$1 == n { print $2 "+" $3; exit }' "$file") for $remap_user"
    else todo "$file: allocate 65536 IDs to $remap_user (next free range $(next_subid_range))"; fi
  done
  local overlaps
  overlaps=$(bridge_overlaps)
  if [[ -n $overlaps ]]; then block "$bridge_address overlaps: $(tr '\n' ' ' <<<"$overlaps")- pass --bridge-address"
  else ok "$bridge_address does not overlap host routes or addresses"; fi
  if [[ -d /sys/class/net/$bridge ]]; then info "bridge $bridge exists"; fi
  local probe=$data_root fstype
  while [[ ! -e $probe ]]; do probe=$(dirname "$probe"); done
  fstype=$(findmnt -n -T "$probe" -o FSTYPE 2>/dev/null || true)
  info "data root $data_root on ${fstype:-?} ($(df -h --output=avail "$probe" 2>/dev/null | tail -n 1 | tr -d ' ') free)"
  if [[ $fstype == xfs ]] && has xfs_info; then
    [[ $(xfs_info "$(findmnt -n -T "$probe" -o TARGET)" 2>/dev/null) == *ftype=1* ]] ||
      block "the XFS filesystem holding $data_root lacks ftype=1 (overlay2 needs d_type)"
  fi
  local state_now=missing
  [[ -f $unit_file ]] && state_now=installed
  if [[ $state_now == installed && -r $unit_file && $(<"$unit_file") == "$(render_unit)" && -r $daemon_config &&
    $(<"$daemon_config") == "$(render_daemon_json)" ]] && slices_match; then
    ok "$engine_service, $daemon_config and the slices ($top_slice, $kernel_slice, $data_slice, $slice) match"
  elif [[ $state_now == installed ]]; then todo "$engine_service, $daemon_config or the slices differ from this script's (engine updates them)"
  else todo "install $engine_service, $daemon_config and the slices $top_slice, $kernel_slice, $data_slice and $slice"; fi
  [[ ! -e $legacy_slice_file ]] || todo "$legacy_slice_file is the sandbox slice before capybara-lanes.slice (engine removes it)"
  if engine_active; then
    check_engine_runtime
  elif [[ $state_now == installed ]]; then todo "$engine_service is not running"
  fi
}

# Shared by precheck, compose and preflight: verify the dedicated socket directory holds only the
# Engine socket. Returns non-zero if the directory cannot be listed (fail closed, never empty).
engine_socket_dir_extras() {
  local sock_name listing entry extras=()
  sock_name=$(basename "$engine_socket")
  listing=$(LC_ALL=C ls -1A "$engine_socket_dir" 2>/dev/null) || return 1
  while IFS= read -r entry; do
    [[ -z $entry || $entry == "$sock_name" ]] && continue
    extras+=("$entry")
  done <<<"$listing"
  printf '%s' "${extras[*]}"
}

# Silent boolean trust check shared by engine rerun probing and compose: verifies the dedicated
# socket directory is 0:<gid> 0750 with only engine.sock, and the socket is a non-symlink Unix
# socket owned by 0:<gid> and not world-writable.
engine_socket_trusted() {
  local gid dir_om extras sock_om sock_mode
  gid=$(group_gid "$engine_group")
  [[ -n $gid && ! -L $engine_socket_dir && -d $engine_socket_dir ]] || return 1
  dir_om=$(owner_mode "$engine_socket_dir" || true)
  [[ $dir_om == "0:$gid 750" ]] || return 1
  extras=$(engine_socket_dir_extras) || return 1
  [[ -z $extras ]] || return 1
  [[ ! -L $engine_socket && -S $engine_socket ]] || return 1
  sock_om=$(owner_mode "$engine_socket" || true)
  sock_mode=${sock_om##* }
  [[ ${sock_om% *} == "0:$gid" && $sock_mode =~ ^[0-7]+$ ]] || return 1
  (( (8#$sock_mode & 2) == 0 ))
}

# Shared by precheck and preflight: the documented host preflight against the running Engine.
check_engine_runtime() {
  local gid dir_om extras sock_om socket_uid socket_gid socket_mode json socket_ok=true
  engine_socket_ok=false
  gid=$(group_gid "$engine_group")
  if [[ -L $engine_socket_dir || ! -d $engine_socket_dir ]]; then
    block "$engine_socket_dir is not a dedicated socket directory"
    return
  fi
  if [[ -n $gid ]]; then
    dir_om=$(owner_mode "$engine_socket_dir" || true)
    if [[ $dir_om != "0:$gid 750" ]]; then
      block "$engine_socket_dir must be 0:$gid mode 0750 (got ${dir_om:-unknown})"
      socket_ok=false
    fi
  fi
  if ! extras=$(engine_socket_dir_extras); then
    block "cannot list $engine_socket_dir; refusing to trust the dedicated Engine socket"
    socket_ok=false
  elif [[ -n $extras ]]; then
    block "$engine_socket_dir must contain only $(basename "$engine_socket") (unexpected: $extras)"
    socket_ok=false
  fi
  if [[ -L $engine_socket ]]; then block "$engine_socket must not be a symlink"; return; fi
  if [[ ! -S $engine_socket ]]; then block "$engine_socket is missing"; return; fi
  sock_om=$(owner_mode "$engine_socket" || true)
  socket_uid=${sock_om%%:*}
  socket_gid=${sock_om#*:}; socket_gid=${socket_gid%% *}
  socket_mode=${sock_om##* }
  if [[ ! $socket_gid =~ ^[0-9]+$ ]] || ((socket_gid <= 0)) || [[ $socket_gid != "$gid" ]]; then
    block "socket GID ${socket_gid:-unknown} must be the non-zero GID of $engine_group (${gid:-missing})"
    socket_ok=false
  elif [[ $socket_uid != 0 ]]; then
    block "socket UID ${socket_uid:-unknown} must be 0 (root); rootless sockets owned by a non-root user are unsupported by the guard and peer probe"
    socket_ok=false
  elif [[ ! $socket_mode =~ ^[0-7]+$ ]] || (( (8#$socket_mode & 2) != 0 )); then
    block "socket $engine_socket mode ${socket_mode:-unknown} must not be world-writable"
    socket_ok=false
  fi
  # Never send requests to an untrusted socket or directory.
  if ! "$socket_ok"; then return; fi
  engine_socket_ok=true
  ok "socket $engine_socket, GID $socket_gid ($engine_group)"
  [[ -n $default_id ]] || default_id=$(docker_default info --format '{{.ID}}' 2>/dev/null || true)
  if ! has jq || ! has curl; then block 'jq and curl are needed to check the dedicated Engine'; return; fi
  if ! json=$(engine_api /info 2>/dev/null); then block 'the dedicated Engine does not answer on its socket'; return; fi
  if ! jq -e 'type == "object"' <<<"$json" >/dev/null 2>&1; then
    block 'the dedicated Engine returned invalid JSON from /info'
    return
  fi
  local engine_id os_type cg_ver cfs_quota cfs_period mem_limit swap_limit pids_limit
  local has_seccomp has_userns has_rootless root runtime_ok=true
  {
    IFS= read -r engine_id
    IFS= read -r os_type
    IFS= read -r cg_ver
    IFS= read -r cfs_quota
    IFS= read -r cfs_period
    IFS= read -r mem_limit
    IFS= read -r swap_limit
    IFS= read -r pids_limit
    IFS= read -r has_seccomp
    IFS= read -r has_userns
    IFS= read -r has_rootless
    IFS= read -r root
  } < <(jq -r '
    def s(v): if (v | type) == "string" then (v | gsub("[\r\n]"; " ")) else "" end;
    def b(v): if v == true then "true" else (v | tostring | gsub("[\r\n]"; " ")) end;
    def has_opt(o): if ((.SecurityOptions // []) | index(o)) != null then "true" else "false" end;
    s(.ID), s(.OSType), s(.CgroupVersion),
    b(.CpuCfsQuota), b(.CpuCfsPeriod), b(.MemoryLimit), b(.SwapLimit), b(.PidsLimit),
    has_opt("name=seccomp,profile=builtin"), has_opt("name=userns"), has_opt("name=rootless"),
    s(.DockerRootDir)
  ' <<<"$json" 2>/dev/null || true)

  if [[ -z $default_id ]]; then
    runtime_ok=false
    block 'default Compose Engine ID is unavailable; check the default Docker daemon before enabling isolation'
  elif [[ -z $engine_id ]]; then
    runtime_ok=false
    block 'dedicated Engine reported an empty ID; verify the dedicated daemon is healthy'
  elif [[ $engine_id == "$default_id" ]]; then
    runtime_ok=false
    block "dedicated Engine ID matches the default Compose Engine ($engine_id); run a separate Docker Engine daemon for extensions"
  fi
  if [[ $os_type != linux ]]; then
    runtime_ok=false
    block "dedicated Engine OSType is ${os_type:-missing}, expected linux; run the dedicated Engine on Linux"
  fi
  if [[ $cg_ver != 2 ]]; then
    runtime_ok=false
    block "dedicated Engine CgroupVersion is ${cg_ver:-missing}, expected 2; switch the host to unified cgroup v2 and restart the dedicated Engine"
  fi
  if [[ $cfs_quota != true ]]; then
    runtime_ok=false
    block "dedicated Engine CpuCfsQuota is ${cfs_quota:-missing}, expected true; enable CONFIG_CFS_BANDWIDTH and cpu cgroup v2 delegation"
  fi
  if [[ $cfs_period != true ]]; then
    runtime_ok=false
    block "dedicated Engine CpuCfsPeriod is ${cfs_period:-missing}, expected true; enable CONFIG_CFS_BANDWIDTH and cpu cgroup v2 delegation"
  fi
  if [[ $mem_limit != true ]]; then
    runtime_ok=false
    block "dedicated Engine MemoryLimit is ${mem_limit:-missing}, expected true; enable CONFIG_MEMCG and memory cgroup v2 delegation"
  fi
  if [[ $swap_limit != true ]]; then
    runtime_ok=false
    block "dedicated Engine SwapLimit is ${swap_limit:-missing}, expected true; enable CONFIG_MEMCG_SWAP (swap accounting) and memory cgroup v2 delegation"
  fi
  if [[ $pids_limit != true ]]; then
    runtime_ok=false
    block "dedicated Engine PidsLimit is ${pids_limit:-missing}, expected true; enable CONFIG_CGROUP_PIDS and pids cgroup v2 delegation"
  fi
  if [[ $has_seccomp != true ]]; then
    runtime_ok=false
    block 'dedicated Engine lacks the built-in seccomp profile (name=seccomp,profile=builtin); enable CONFIG_SECCOMP_FILTER and remove unconfined seccomp overrides'
  fi
  if [[ $has_userns == true ]]; then
    :
  elif [[ $has_rootless == true ]]; then
    runtime_ok=false
    block "dedicated Engine runs rootless Docker (name=rootless), which is unsupported because the guard and peer probe require a root-owned (UID 0) Engine socket; configure a rootful dedicated Engine with userns-remap in $daemon_config"
  else
    runtime_ok=false
    block "dedicated Engine lacks userns-remap (name=userns); configure userns-remap in $daemon_config"
  fi
  if "$runtime_ok"; then
    ok "host preflight: $(jq -c '{CgroupVersion, CgroupDriver, CpuCfsQuota, CpuCfsPeriod, MemoryLimit, SwapLimit, PidsLimit, SecurityOptions}' <<<"$json")"
  fi
  if [[ $root == "$data_root"/* ]]; then ok "data root $root"; else warn "dedicated Engine root $root is not under $data_root"; fi
}

check_state() {
  section 'State filesystem'
  local unit backing account
  unit=$(state_mount_unit)
  for account in "$guard_uid:passwd" "$kernel_gid:passwd" "$kernel_gid:group"; do
    if getent "${account#*:}" "${account%%:*}" >/dev/null 2>&1; then
      if [[ $account == "$guard_uid:passwd" ]]; then
        block "host UID $guard_uid belongs to $(getent passwd "$guard_uid" | cut -d: -f1); the guard owns the state directory as $guard_uid"
      else
        warn "host ${account#*:} ID $kernel_gid belongs to $(getent "${account#*:}" "$kernel_gid" | cut -d: -f1); it can read the kernel's staging directory"
      fi
    fi
  done
  if [[ -f /etc/systemd/system/$unit ]]; then
    if [[ $(<"/etc/systemd/system/$unit") == "$(render_mount)" ]]; then ok "mount unit $unit"; else todo "mount unit $unit differs"; fi
  else todo "install the mount unit $unit"; fi
  if backing=$(loop_backing) && [[ $backing == "$state_image" ]]; then
    ok "$state_mount is the loop image $state_image ($(findmnt -n -M "$state_mount" -o FSTYPE,SIZE,OPTIONS | tr -s ' '))"
  elif mountpoint -q "$state_mount" 2>/dev/null; then
    block "$state_mount is mounted from $(findmnt -n -M "$state_mount" -o SOURCE), not $state_image"
  else
    local probe=$state_image
    while [[ ! -e $probe ]]; do probe=$(dirname "$probe"); done
    if [[ -f $state_image ]]; then todo "mount $state_image at $state_mount"
    else todo "create the $state_size ext4 image $state_image ($(df -h --output=avail "$probe" 2>/dev/null | tail -n 1 | tr -d ' ') free there) and mount it at $state_mount"; fi
    if [[ -d $state_mount ]] && [[ -n $(find "$state_mount" -mindepth 1 -maxdepth 1 -print -quit 2>/dev/null) ]]; then
      block "$state_mount is not empty; refusing to mount over it"
    fi
    return
  fi
  check_state_dirs
}

check_state_dirs() {
  local dir expected want target
  for dir in "$state_dir" "$state_dir/binds" "$state_dir/stage"; do
    case "$dir" in
      */stage) want="$guard_uid:$kernel_gid 2770" ;;
      *) want="$guard_uid:$guard_uid 755" ;;
    esac
    if [[ -L $dir ]]; then block "$dir is a symlink"; continue; fi
    expected=$(owner_mode "$dir" || true)
    if [[ -z $expected ]]; then
      todo "create $dir ($want)"
      continue
    fi
    target=$(findmnt -n -T "$dir" -o TARGET 2>/dev/null || true)
    if [[ $target != "$state_mount" ]]; then
      block "$dir is on ${target:-an unknown mount}, expected $state_mount"
    elif [[ $expected != "$want" ]]; then
      todo "$dir is $expected, want $want"
    else
      ok "$dir ($want)"
    fi
  done
  if [[ -d $state_dir/stage && ! -L $state_dir/stage && -d $state_dir/binds && ! -L $state_dir/binds ]]; then
    local stage_mount binds_mount
    stage_mount=$(findmnt -n -T "$state_dir/stage" -o TARGET 2>/dev/null || true)
    binds_mount=$(findmnt -n -T "$state_dir/binds" -o TARGET 2>/dev/null || true)
    if [[ -z $stage_mount || -z $binds_mount || $stage_mount != "$binds_mount" ]]; then
      block "$state_dir/stage (${stage_mount:-unknown}) and $state_dir/binds (${binds_mount:-unknown}) must share one mount"
    fi
  fi
}

check_runtime_image_spec() {
  local id=$1 img_os img_vols spec_ok=true
  img_os=$(docker_isolated image inspect --format '{{.Os}}' "$id" 2>/dev/null || true)
  img_vols=$(docker_isolated image inspect --format '{{range .Config.Volumes}}volume {{end}}' "$id" 2>/dev/null || true)
  if [[ $img_os != linux ]]; then
    spec_ok=false
    block "runtime image $id has Os=${img_os:-unknown}, expected linux; load the official Linux capybara-extension-runtime image"
  fi
  if [[ -n ${img_vols// /} ]]; then
    spec_ok=false
    block "runtime image $id declares Volumes; the isolated runtime requires an image without declared volumes"
  fi
  "$spec_ok"
}

check_runtime() {
  section 'Extension runtime image'
  local id
  id=$(runtime_value IMAGE_ID)
  if [[ -z $id ]]; then todo "load the release's runtime image (runtime --runtime-digest ...)"; return; fi
  info "$runtime_env: version $(runtime_value VERSION), digest sha256:$(runtime_value DIGEST)"
  if engine_active; then
    if ! "$engine_socket_ok"; then
      block 'skipping runtime image inspection because the dedicated Engine socket or directory check failed'
    elif docker_isolated image inspect "$id" >/dev/null 2>&1; then
      if check_runtime_image_spec "$id"; then
        ok "image $id is on the dedicated Engine (linux, no declared volumes)"
      fi
    else
      todo "image $id is not on the dedicated Engine"
    fi
  else
    todo "image $id is not on the dedicated Engine"
  fi
}

check_compose() {
  section "Compose deployment $compose_dir"
  if [[ ! -f $compose_dir/compose.yaml ]]; then block "$compose_dir/compose.yaml not found"; return; fi
  if [[ ! -r $(env_file) ]]; then block "$(env_file) not readable"; return; fi
  if compose_version_ok; then ok "docker compose $(docker_default compose version --short 2>/dev/null)"
  else block 'docker compose 2.23 or newer is required'; fi
  local v
  v=$(env_value CAPYBARA_VERSION)
  info "CAPYBARA_VERSION=${v:-unset}"
  env_markers_ok || block "$(markers_message)"
  check_deployment_labels block
  if env_block_present; then ok 'activated: the managed .env block is present'
  elif [[ -f $(staged_env) ]]; then info 'staged: .env.isolation present, .env not activated (compose --activate in the window)'
  else todo 'stage the settings (compose), activate them in the window (compose --activate)'; fi
  local stripped key
  stripped=$(env_without_block)
  for key in ${env_keys//|/ }; do
    if grep -Eq "^(export[[:space:]]+)?$key=" <<<"$stripped"; then
      block "$(env_file) sets $key outside the managed block; merge it by hand first"
    fi
  done
  local file
  for file in compose.extension-isolation.yaml extension-engine-proxy/haproxy.cfg compose.isolation-host.yaml; do
    if [[ -f $compose_dir/$file ]]; then info "$file present"; else todo "copy $file from the release"; fi
  done
  if [[ -f $compose_dir/docker-compose.yml || -f $compose_dir/docker-compose.yaml ]]; then
    block 'the directory uses docker-compose.y(a)ml; the overlays assume compose.yaml'
  fi
  local services
  if services=$(compose config --services 2>/dev/null | tr '\n' ' '); then
    info "services: $services"
    if "$bundled_postgres" && [[ " $services " != *" postgres "* ]]; then
      block '--bundled-postgres needs a postgres service in the Compose model'
    fi
  else
    warn 'docker compose config failed; run it in the directory to see why'
  fi
  check_db_roles
  check_postgres_socket
}

# The deployment's database roles, read from what the serving roles actually get: the running api
# container's environment (else the Compose model) and a mounted config file. Only key names and
# non-secret values are read. The kernel always runs split roles with its sealed extension logins
# (the 2026-12-05 provisioning design); only db.rls is checked here.
db_keys='' db_rls='' db_sources='' db_blind=''
read_db_config() {
  db_keys='' db_rls='' db_sources='' db_blind=''
  has docker || { db_blind='docker is not available'; return; }
  local id env config_source config_file
  id=$(docker_default ps -q --filter label=com.docker.compose.service=api \
    --filter "label=com.docker.compose.project.working_dir=$compose_dir" 2>/dev/null | head -n 1 || true)
  if [[ -n $id ]]; then
    env=$(docker_default inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$id" 2>/dev/null || true)
    db_sources='the running api container'
  else
    # Compose prints environment entries as KEY: value under each service.
    env=$(compose config 2>/dev/null | sed -n 's/^[[:space:]]*\(CAPYBARA_[A-Z0-9_]*\): *\(.*\)$/\1=\2/p' || true)
    db_sources='the Compose model (api is not running)'
  fi
  db_keys=$(awk -F= '/^CAPYBARA_DB__/ && $2 != "" { print $1 }' <<<"$env" | sort -u | tr '\n' ' ')
  db_rls=$(sed -n 's/^CAPYBARA_DB__RLS=//p' <<<"$env" | tail -n 1 | tr -d "\"'")
  config_source=$(sed -n 's/^CAPYBARA_CONFIG_SOURCE=//p' <<<"$env" | tail -n 1)
  config_file=$(sed -n 's/^CAPYBARA_CONFIG_FILE=//p' <<<"$env" | tail -n 1)
  if [[ $config_source == nacos ]]; then db_blind='settings in Nacos are not visible to this script'; fi
  if [[ $config_source != nacos && -n $config_file && -n $id ]]; then
    # Map the file through the container's bind mounts and read the db section's keys.
    local host_file='' dest src
    while read -r dest src; do
      [[ -n $dest && $config_file == "$dest"* ]] && host_file=$src${config_file#"$dest"}
    done < <(docker_default inspect --format '{{range .Mounts}}{{.Destination}} {{.Source}}{{println}}{{end}}' "$id" 2>/dev/null || true)
    if [[ -n $host_file && -r $host_file ]]; then
      local section
      section=$(awk '/^db:/ { in_db = 1; next } /^[^[:space:]#]/ { in_db = 0 } in_db' "$host_file")
      grep -Eq '^[[:space:]]+provisionerUrl:[[:space:]]*[^[:space:]]' <<<"$section" && db_keys+='CAPYBARA_DB__PROVISIONER_URL '
      [[ -n $db_rls ]] || db_rls=$(sed -n 's/^[[:space:]]\{1,\}rls:[[:space:]]*["'\'']\{0,1\}\([a-z]*\).*/\1/p' <<<"$section" | head -n 1)
      db_sources+=" and $config_file"
    else
      db_blind="the config file $config_file is not readable on the host"
    fi
  fi
}

check_db_roles() {
  read_db_config
  info "database settings read from $db_sources${db_keys:+: ${db_keys% }}"
  info 'isolated extensions log in through their lane gate, which authenticates upstream with the sealed password (the sandbox holds none)'
  if [[ $db_rls == enforce ]]; then ok 'db.rls: enforce'
  elif [[ -n $db_blind && -z $db_rls ]]; then info 'db.rls not visible here (the release runbook rehearses with enforce)'
  else warn "db.rls is ${db_rls:-unset} (the release runbook rehearses with enforce)"; fi
}

check_postgres_socket() {
  if "$bundled_postgres"; then
    if [[ -S $pg_socket ]]; then ok "bundled PostgreSQL socket $pg_socket"
    else todo "bundled PostgreSQL publishes its socket in $pg_dir once postgres is recreated in the window"; fi
  elif [[ -n $pg_socket ]]; then
    if [[ -S $pg_socket ]]; then ok "PostgreSQL socket $pg_socket"
    else block "$pg_socket is not a socket: publish the PostgreSQL socket directory on the host first (README.md)"; fi
    if pg_parent_private; then ok "$(dirname "$(dirname "$pg_socket")") is root-only"
    else block "$(dirname "$(dirname "$pg_socket")") must be root-owned with mode 0700, so only bind mounts reach the socket"; fi
    [[ $(dirname "$pg_socket") != "$state_mount"* ]] || block "keep the PostgreSQL socket off the state filesystem $state_mount"
  else
    block 'no PostgreSQL socket: pass --pg-socket PATH with --pg-container NAME, or --bundled-postgres (extensionHost.isolation.postgresSocket)'
    return
  fi
  if has docker && { "$bundled_postgres" || [[ -n $pg_container ]]; }; then
    local probe=0
    pg_passwordless || probe=$?
    case "$probe" in
      0) ok 'PostgreSQL refuses local socket logins without a password' ;;
      1) block 'PostgreSQL accepts local socket logins without a password (trust): anything with the socket is a superuser. Set every local line in pg_hba.conf to scram-sha-256 and reload (README.md)' ;;
      *) block "cannot confirm that local socket logins require a password: $(tr -s '\n' ' ' <<<"$pg_probe_output")" ;;
    esac
  else
    block 'pass --pg-container NAME so precheck can verify the socket refuses password-less logins'
  fi
}

check_reboot_impact() {
  section 'Reboot impact (cgroup v2 switch)'
  local unit units=() disabled=()
  if has systemctl && [[ -d /run/systemd/system ]]; then
    mapfile -t units < <(systemctl list-units --type=service --state=running --no-legend --plain 2>/dev/null | awk '{ print $1 }')
    for unit in "${units[@]}"; do
      case "$(systemctl is-enabled "$unit" 2>/dev/null || true)" in
        enabled|enabled-runtime|static|indirect|generated|alias) ;;
        *)
          # Started through another unit (docker.service wants containerd.service) or a socket.
          [[ -z $(systemctl show -p WantedBy -p RequiredBy -p BoundBy -p TriggeredBy --value "$unit" 2>/dev/null | tr -d '[:space:]') ]] ||
            continue
          [[ $unit == user@*.service ]] || disabled+=("$unit")
          ;;
      esac
    done
    if ((${#disabled[@]})); then warn "running but not enabled, so not started after a reboot: ${disabled[*]}"
    else ok "every running service is enabled or started by another unit (${#units[@]} running)"; fi
    local failed
    failed=$(systemctl list-units --state=failed --no-legend --plain 2>/dev/null | awk '{ print $1 }' | tr '\n' ' ' || true)
    [[ -z $failed ]] || info "already failed before the reboot: $failed"
    for unit in sshd.service docker.service; do
      if systemctl is-enabled --quiet "$unit" 2>/dev/null; then ok "$unit enabled"; else warn "$unit is not enabled"; fi
    done
    local vpn
    vpn=$(systemctl list-units --type=service --state=running --no-legend --plain 2>/dev/null | awk '$1 ~ /^(openvpn|wg-quick|strongswan|ipsec|frpc|tailscaled|zerotier)/ { print $1 }' | tr '\n' ' ' || true)
    [[ -z $vpn ]] || info "VPN or tunnel services (remote access depends on them): $vpn"
    # A filesystem mounted by hand (no fstab line, no unit) is missing after the reboot, for
    # example a Docker data root on a data disk.
    local target fstype unit_name source_path
    while read -r target fstype; do
      [[ $target == / || $target == /boot* ]] && continue
      unit_name=$(systemd-escape --path --suffix=mount "$target" 2>/dev/null || true)
      source_path=$(systemctl show -p FragmentPath -p SourcePath --value "$unit_name" 2>/dev/null | tr -d '\n' || true)
      [[ -n $source_path ]] || warn "mount $target ($fstype) has no fstab line or unit: it is gone after a reboot"
    done < <(findmnt -rn -o TARGET,FSTYPE 2>/dev/null | awk '$2 ~ /^(ext[234]|xfs|btrfs|nfs4?|cifs|fuse\..*|vfat)$/ && $1 !~ /^\/(var\/lib\/docker|run\/docker|proc|sys)/')
  fi
  # The Docker data root on its own disk must come back before Docker, or Docker starts empty.
  local root mount_target options
  root=$(docker_default info --format '{{.DockerRootDir}}' 2>/dev/null || true)
  if [[ -n $root ]]; then
    mount_target=$(findmnt -n -T "$root" -o TARGET 2>/dev/null || true)
    if [[ -n $mount_target && $mount_target != / ]]; then
      options=$(findmnt --fstab -n -M "$mount_target" -o OPTIONS 2>/dev/null || true)
      if [[ -z $options ]]; then warn "the Docker data root $root is on $mount_target, which has no fstab line"
      elif [[ ,$options, == *,nofail,* || ,$options, == *,noauto,* ]]; then
        warn "the Docker data root $root is on $mount_target mounted with nofail or noauto ($options): if it fails, Docker starts on an empty directory"
      else ok "the Docker data root $root is on $mount_target from fstab ($options)"; fi
    fi
  fi
  if has findmnt && [[ $EUID -eq 0 ]]; then
    # findmnt --verify exits non-zero only on errors; it prints a summary line even when clean.
    local verify verify_rc=0 problems
    verify=$(findmnt --verify 2>&1) || verify_rc=$?
    if [[ $verify == *"can't read"* ]]; then
      info 'findmnt --verify: no fstab to read'
    elif ((verify_rc != 0)); then
      problems=$(awk '/^\// { target = $1 } /\[E\]/ { sub(/^[[:space:]]*/, ""); print target ": " $0 } / parse errors?, /' <<<"$verify")
      warn "findmnt --verify reports fstab errors: $(tr -s '\n' ' ' <<<"${problems:-$verify}")"
    elif [[ $verify == *'[W]'* ]]; then
      info "findmnt --verify: $(grep -E ' parse errors?, ' <<<"$verify" || echo 'warnings only')"
    fi
  fi
  if has needs-restarting; then
    local pending
    pending=$(needs-restarting -r 2>/dev/null | tail -n +2 | tr -s '\n' ' ' || true)
    if ! needs-restarting -r >/dev/null 2>&1; then info "updated packages take effect at this reboot: $pending"; fi
  fi
  if systemctl is-active --quiet firewalld 2>/dev/null; then info 'firewalld is active (its permanent rules return; runtime-only rules do not)'
  elif systemctl is-enabled --quiet iptables 2>/dev/null; then info 'iptables-services restores /etc/sysconfig/iptables at boot'
  else info 'no firewall service restores rules at boot: rules added by hand (not by Docker) are lost; inventory saves iptables-save for comparison'; fi
}

check_containers() {
  has docker || return 0
  if ! has jq; then
    warn 'jq is not installed, so the container review was skipped: install it (dnf -y install jq) and rerun precheck'
    return 0
  fi
  local ids report line
  ids=$(docker_default ps -aq 2>/dev/null) || return 0
  [[ -n $ids ]] || { info 'no containers on the default Engine'; return 0; }
  # shellcheck disable=SC2086 # one ID per word
  report=$(docker_default inspect $ids 2>/dev/null | jq -r '
    # Only these version keys are printed; other environment values may be secrets.
    def envkeys: (.Config.Env // []) | map(capture("^(?<k>[A-Z_]+)=(?<v>.*)$")) |
      map(select(.k | test("^(JAVA_VERSION|JDK_VERSION|MYSQL_VERSION|MYSQL_MAJOR|MARIADB_VERSION|ELASTIC_VERSION|ES_VERSION|NODE_VERSION|PG_VERSION|GOLANG_VERSION|DOTNET_VERSION|ASPNETCORE_VERSION)$")));
    .[] | (.Name | ltrimstr("/")) as $n | .Config.Image as $img |
    .HostConfig as $h | .State.Status as $st | ($h.RestartPolicy.Name // "no") as $rp |
    [
      (if $st == "running" and ($rp == "no" or $rp == "") then "warn  \($n): running with restart policy no; it stays stopped after the reboot" else empty end),
      (if $st == "running" and $rp == "on-failure" then "warn  \($n): restart policy on-failure; check it after the reboot" else empty end),
      (if $st != "running" and $rp == "always" then "warn  \($n): stopped with restart policy always; Docker starts it at boot" else empty end),
      (if ($h.CpusetCpus // "") != "" or ($h.CpusetMems // "") != "" then "warn  \($n): cpuset limits; they apply under cgroup v2 only if cgroup.controllers lists cpuset after the reboot" else empty end),
      (if ($h.BlkioWeight // 0) > 0 or (($h.BlkioWeightDevice // []) | length) > 0 then "warn  \($n): blkio weight; under cgroup v2 it needs io.weight or BFQ, check after the reboot" else empty end),
      (if ($h.KernelMemory // 0) > 0 then "warn  \($n): kernel memory limit; ignored under cgroup v2" else empty end),
      (if ($h.MemorySwappiness // -1) >= 0 then "info  \($n): memory swappiness is ignored under cgroup v2" else empty end),
      (if ($h.CpuRealtimeRuntime // 0) > 0 then "warn  \($n): real-time CPU runtime; not supported under cgroup v2" else empty end),
      (if ($h.CgroupParent // "") != "" then "warn  \($n): cgroup parent \($h.CgroupParent); the systemd driver needs a NAME.slice" else empty end),
      (if ($h.OomKillDisable // false) then "info  \($n): OOM kill disable is ignored under cgroup v2" else empty end),
      (if (.Mounts // []) | any((.Source // "") | startswith("/sys/fs/cgroup")) then "warn  \($n): mounts /sys/fs/cgroup; it must understand cgroup v2" else empty end),
      (if ((.Config.Entrypoint // []) + (.Config.Cmd // []) | map(tostring) | any(test("(^|/)(init|systemd)$"))) then "warn  \($n): runs systemd or init as PID 1; systemd older than 247 inside a container (CentOS 7 images) needs cgroup v1" else empty end),
      (if ($img | test("dind|docker:.*dind|kindest|k3s|rancher|kubelet|podman"; "i")) then "warn  \($n) (\($img)): a nested container runtime; it must support cgroup v2" else empty end),
      (if ($img | test("java|jdk|jre|tomcat|mysql|mariadb|elastic|kibana|logstash|kafka|zookeeper|nacos|rocketmq|jenkins|sonar|nexus|flink|spark|hadoop|node"; "i")) or (envkeys | length) > 0
        then "check \($n) (\($img)) \(envkeys | map("\(.k)=\(.v)") | join(" ")): verify its memory and CPU detection on cgroup v2" else empty end)
    ] | .[]') || { warn 'could not inspect the containers'; return 0; }
  # Read from a here-string, not a pipe, so the warning count stays in this shell.
  while IFS= read -r line; do
    case "$line" in
      warn*) warn "${line#warn  }" ;;
      info*) info "${line#info  }" ;;
      check*) info "${line#check }" ;;
    esac
  done <<<"$report"
  info "$(printf '%s\n' "$ids" | wc -l | tr -d ' ') containers inspected; the full list with restart policies is in inventory"
}

cmd_precheck() {
  engine_socket_ok=false
  printf 'Capybara isolated extension host precheck (read-only)\n'
  check_host
  check_cgroup
  check_security
  check_docker
  check_engine
  check_state
  check_runtime
  if [[ -n $compose_dir && -d $compose_dir ]]; then compose_dir=$(cd "$compose_dir" && pwd -P); fi
  if [[ -n $compose_dir ]]; then check_compose
  else section 'Compose deployment'; info 'pass --compose-dir DIR (and --pg-socket or --bundled-postgres) to check the deployment'; fi
  check_reboot_impact
  check_containers
  printf '\nSummary: %d blocking, %d to change, %d warnings.\n' "$blocks" "$todos" "$warns"
  if ((blocks)); then exit 2; elif ((todos)); then exit 1; fi
}

# ---------------------------------------------------------------------------------------------
# inventory and compare.

collect() {
  case "$1" in
    # Docker's per-container mounts and network namespaces come and go; leave them out.
    units) systemctl list-units --type=service,socket,timer,mount --state=active --no-legend --plain 2>/dev/null |
      awk '$1 !~ /(^run-docker-|^run-containerd-|^run-netns-|overlay2.*-merged\.mount$|-shm\.mount$)/ { print $1 }' | sort ;;
    enabled) systemctl list-unit-files --state=enabled --no-legend 2>/dev/null | awk '{ print $1 }' | sort ;;
    mounts) findmnt -rn -o TARGET,SOURCE,FSTYPE 2>/dev/null | awk '$1 !~ /^\/(proc|sys|dev|run\/user|var\/lib\/docker|run\/docker|run\/containerd|run\/netns)/ && $3 !~ /^(overlay|nsfs|tmpfs|proc|sysfs|cgroup2?|devpts|mqueue|debugfs|tracefs|bpf|securityfs|pstore|configfs|hugetlbfs|autofs|fusectl|binfmt_misc|rpc_pipefs)$/' | sort ;;
    addresses) ip -o addr show 2>/dev/null | awk '$2 !~ /^veth/ { print $2, $3, $4 }' | sort ;;
    routes) { ip -4 route show table all; ip -6 route show table main; } 2>/dev/null |
      sed 's/ linkdown//; s/ expires [0-9]*sec//' | grep -v '^local \|^broadcast \|^fe80\|^multicast ' | sort ;;
    rules) ip rule show 2>/dev/null | sort ;;
    nftables) nft list ruleset 2>/dev/null | grep -v 'counter packets\|^#' | sed 's/^[[:space:]]*//' | sort ;;
    sysctl) sysctl -a 2>/dev/null | grep -Ev '^(kernel\.random|fs\.(dentry-state|inode-|file-nr|quota)|kernel\.ns_last_pid|kernel\.pty\.nr|net\.netfilter\.nf_conntrack_count|.*stable_secret|kernel\.sched_domain|fs\.aio-nr|kernel\.perf_event_max)' |
      grep -Ev '\.(veth|br-|docker)' | sort ;;
    modules) lsmod 2>/dev/null | awk 'NR > 1 { print $1 }' | sort ;;
    swap) { swapon --show=NAME,SIZE --noheadings; printf 'thp %s\n' "$(cat /sys/kernel/mm/transparent_hugepage/enabled 2>/dev/null)"; } 2>/dev/null | sort ;;
    listening) ss -Hlntu 2>/dev/null | awk '{ print $1, $5 }' | sort -u ;;
    iptables) iptables-save 2>/dev/null | sed -e 's/\[[0-9]*:[0-9]*\]//' -e '/^#/d' | sort ;;
    containers)
      local ids
      ids=$(docker_default ps -aq 2>/dev/null) || return 0
      [[ -n $ids ]] || return 0
      # shellcheck disable=SC2086 # one ID per word
      docker_default inspect --format '{{.Name}} {{.State.Status}} restart={{.HostConfig.RestartPolicy.Name}}{{if .State.Health}} health={{.State.Health.Status}}{{end}}' $ids 2>/dev/null |
        sed 's#^/##' | sort ;;
    host) printf 'kernel %s\ncmdline %s\ncgroup %s\n' "$(uname -r)" "$(cat /proc/cmdline 2>/dev/null)" "$(cgroup_fs)" | sort ;;
  esac
}
categories='host units enabled mounts addresses routes rules listening iptables nftables sysctl modules swap containers'

cmd_inventory() {
  require_root
  local dir=${inventory_dir:-$lib_dir/inventory/$(date +%Y%m%d-%H%M%S)} category
  if "$dry_run"; then printf 'Would save the inventory to %s (%s).\n' "$dir" "$categories"; return; fi
  mkdir -p "$dir"
  chmod 0700 "$dir"
  # A missing tool (nft, iptables-save) leaves its category empty.
  for category in $categories; do collect "$category" >"$dir/$category.txt" || true; done
  printf 'Saved the inventory to %s. After the reboot run:\n  bash %s compare %s\n' "$dir" "$0" "$dir"
}

cmd_compare() {
  [[ -n $inventory_dir && -d $inventory_dir ]] || die 'compare needs the inventory directory.'
  local category missing added now
  for category in $categories; do
    [[ -r $inventory_dir/$category.txt ]] || continue
    now=$(collect "$category" || true)
    missing=$(comm -23 "$inventory_dir/$category.txt" <(printf '%s\n' "$now" | sed '/^$/d'))
    added=$(comm -13 "$inventory_dir/$category.txt" <(printf '%s\n' "$now" | sed '/^$/d'))
    section "$category"
    if [[ -z $missing && -z $added ]]; then ok 'unchanged'; continue; fi
    [[ -z $missing ]] || { warn 'before the reboot, not now:'; printf '%s\n' "$missing" | indent; }
    if [[ -n $missing && $category == iptables ]]; then
      info 'Docker recreates its rules for the containers it starts, with new addresses; review rules Docker does not own'
    fi
    [[ -z $added ]] || { info 'new since the snapshot:'; printf '%s\n' "$added" | indent; }
  done
  printf '\nCompare done: %d section(s) lost entries. Expected changes: cmdline and cgroup, container restart counts.\n' "$warns"
}

# ---------------------------------------------------------------------------------------------
# Changes.

install_packages() {
  local packages=()
  has jq || packages+=(jq)
  has curl || packages+=(curl)
  has mkfs.ext4 || packages+=(e2fsprogs)
  has losetup || packages+=(util-linux)
  has ip || packages+=(iproute)
  has diff || packages+=(diffutils)
  ((${#packages[@]})) || return 0
  if has dnf; then run dnf -y install "${packages[@]}"
  else precondition "install ${packages[*]} first"; fi
}

# Add or remove the cgroup argument in GRUB_CMDLINE_LINUX of /etc/default/grub (backup first).
grub_cmdline() {
  local action=$1 current new line
  if [[ ! -r $grub_defaults ]]; then
    printf '  %s not found; nothing to keep in step\n' "$grub_defaults"
    return
  fi
  current=$(<"$grub_defaults")
  line=$(grep -E '^GRUB_CMDLINE_LINUX=' <<<"$current" | tail -n 1 || true)
  if [[ -z $line ]]; then
    [[ $action == remove ]] && return
    precondition "$grub_defaults has no GRUB_CMDLINE_LINUX line; add $cgroup_arg there by hand"
    return
  fi
  if [[ $line != GRUB_CMDLINE_LINUX=\"*\" ]]; then
    precondition "GRUB_CMDLINE_LINUX in $grub_defaults is not double-quoted; edit it by hand"
    return
  fi
  new=$(awk -v a="$cgroup_arg" -v action="$action" '
    /^GRUB_CMDLINE_LINUX=/ {
      v = substr($0, 21, length($0) - 21); n = split(v, w, " "); out = ""
      for (i = 1; i <= n; i++) if (w[i] != a && w[i] != "systemd.unified_cgroup_hierarchy=0") out = out (out == "" ? "" : " ") w[i]
      if (action == "add") out = out (out == "" ? "" : " ") a
      $0 = "GRUB_CMDLINE_LINUX=\"" out "\""
    }
    { print }' <<<"$current")
  if [[ $new == "$current" ]]; then
    printf '  %s already %s\n' "$grub_defaults" "$([[ $action == add ]] && echo "has $cgroup_arg" || echo "lacks $cgroup_arg")"
    return
  fi
  "$dry_run" || cp -p -- "$grub_defaults" "$grub_defaults.bak-isolation-$(date +%Y%m%d-%H%M%S)"
  put_file "$grub_defaults" "$(stat -c '%a' "$grub_defaults")" "$new"
}

cmd_cgroup_v2() {
  require_root
  read_os
  take_lock
  is_rhel8 || precondition 'cgroup-v2 uses grubby on the RHEL 8 family; elsewhere set the kernel argument by hand'
  has grubby || precondition 'grubby not found'
  say 'Check the kernel'
  local config option
  config=$(kernel_config)
  if [[ -z $config ]]; then
    precondition "cannot read /boot/config-$(uname -r) to verify cgroup v2 support"
  else
    for option in MEMCG CGROUP_SCHED CFS_BANDWIDTH CGROUP_PIDS CGROUP_BPF USER_NS SECCOMP_FILTER; do
      grep -Eq "^CONFIG_$option=(y|m)$" <<<"$config" || precondition "the kernel lacks CONFIG_$option"
    done
    printf '  kernel %s has the cpu (CFS bandwidth), memory and pids controllers and cgroup BPF devices\n' "$(uname -r)"
  fi
  say 'Set the kernel argument on every boot entry'
  local args=''
  if has grubby; then args=$(grubby --info=ALL 2>/dev/null | sed -n 's/^args=//p' || true); fi
  if grep -qF 'systemd.unified_cgroup_hierarchy=0' <<<"$args"; then
    run grubby --update-kernel=ALL --remove-args=systemd.unified_cgroup_hierarchy=0
  fi
  if [[ -n $args ]] && ! grep -qvF "$cgroup_arg" <<<"$args"; then
    printf '  every boot entry already has %s\n' "$cgroup_arg"
  else
    run grubby --update-kernel=ALL --args="$cgroup_arg"
  fi
  say "Keep it in $grub_defaults (grub2-mkconfig regenerates kernelopts from it)"
  grub_cmdline add
  say 'Save the pre-reboot inventory'
  inventory_dir=$lib_dir/inventory/pre-cgroup-v2-$(date +%Y%m%d-%H%M%S)
  if "$dry_run"; then
    printf '  would save the inventory to %s\n' "$inventory_dir"
  else
    grubby --info=ALL | sed -n 's/^\(kernel\|args\)=/  \1=/p'
    cmd_inventory
  fi
  if is_cgroup2; then
    printf '\nThe host already runs cgroup v2.\n'
  else
    printf '\nReboot in the planned window (systemctl reboot). Then work through the reboot impact\nchecklist in %s/README.md, starting with: bash %s compare %s\n' \
      "$script_dir" "$0" "$inventory_dir"
  fi
  finish_changes
}

cmd_state() {
  require_root
  read_os
  take_lock
  os_supported || precondition "unsupported OS ${os_name:-unknown} (pass --any-os to try anyway)"
  [[ -d /run/systemd/system ]] || precondition 'the host is not booted with systemd'
  if getent passwd "$guard_uid" >/dev/null; then
    precondition "UID $guard_uid belongs to $(getent passwd "$guard_uid" | cut -d: -f1); the guard owns the state as $guard_uid"
  fi
  [[ $(realpath -m "$state_mount") == "$state_mount" ]] || die "$state_mount must be canonical."
  say 'Install the tools'
  install_packages
  local unit backing=''
  unit=$(state_mount_unit)
  say "State filesystem $state_image at $state_mount"
  backing=$(loop_backing || true)
  if [[ -n $backing && $backing != "$state_image" ]]; then die "$state_mount is mounted from $backing, not $state_image."; fi
  if [[ -z $backing ]] && mountpoint -q "$state_mount" 2>/dev/null; then die "$state_mount is already a different mount."; fi
  write_host_env
  ensure_lib_parent "$state_image"
  [[ ! -L $state_image ]] || die "Refusing a symlink at $state_image."
  if [[ ! -e $state_image ]]; then
    local probe tmp="$state_image.new"
    probe=$(dirname "$state_image")
    while [[ ! -e $probe ]]; do probe=$(dirname "$probe"); done
    local avail need
    avail=$(df -B1M --output=avail "$probe" | tail -n 1 | tr -d ' ')
    need=${state_size%[MG]}; [[ $state_size == *G ]] && need=$((need * 1024))
    printf '  %s MiB free on the filesystem holding %s; the image reserves %s MiB\n' "$avail" "$state_image" "$need"
    ((avail > need + 1024)) || precondition "not enough space for a $state_size image plus 1 GiB headroom"
    [[ ! -e $tmp ]] || run rm -f -- "$tmp"
    run fallocate -l "$state_size" "$tmp"
    run chmod 0600 "$tmp"
    run mkfs.ext4 -q -F -L capyiso "$tmp"
    run mv -n -- "$tmp" "$state_image"
  else
    [[ -f $state_image ]] || die "$state_image must be a regular file."
    if has blkid && [[ $(blkid -p -s TYPE -o value "$state_image" 2>/dev/null) != ext4 ]]; then die "$state_image is not ext4."; fi
    printf '  reusing %s (%s); --state-size applies only when it is created\n' "$state_image" "$(du -h --apparent-size "$state_image" | cut -f1)"
  fi
  if [[ -z $backing ]]; then
    ensure_parent "$state_mount"
    if [[ -d $state_mount && -n $(find "$state_mount" -mindepth 1 -maxdepth 1 -print -quit) ]]; then
      die "Refusing to mount over files in $state_mount."
    fi
  fi
  put_file "/etc/systemd/system/$unit" 0644 "$(render_mount)"
  if "$file_changed"; then run systemctl daemon-reload; fi
  if ! systemctl is-enabled --quiet "$unit" 2>/dev/null || ! mountpoint -q "$state_mount" 2>/dev/null; then
    run systemctl enable --now "$unit"
  fi
  if ! "$dry_run"; then
    [[ $(loop_backing || true) == "$state_image" ]] || die "$state_mount is not the managed loop image after mounting."
    findmnt -n -M "$state_mount" -o TARGET,SOURCE,FSTYPE,SIZE,OPTIONS | sed 's/^/  /'
  fi

  say 'Guard and staging directories'
  local dir
  for dir in "$state_dir" "$state_dir/binds" "$state_dir/stage"; do
    [[ ! -L $dir ]] || die "Refusing a symlink at $dir."
    if [[ -e $dir ]] && [[ $(findmnt -n -T "$dir" -o TARGET) != "$state_mount" ]]; then die "Unexpected mount at $dir."; fi
  done
  ensure_dir "$state_dir" 0755 "$guard_uid" "$guard_uid"
  ensure_dir "$state_dir/binds" 0755 "$guard_uid" "$guard_uid"
  # The kernel (UID/GID 10001 in its containers) writes 0640 archives; setgid keeps the guard's group.
  ensure_dir "$state_dir/stage" 2770 "$guard_uid" "$kernel_gid"
  if ! "$dry_run"; then
    blocks=0 todos=0
    check_state_dirs
    ((blocks == 0 && todos == 0)) || die 'The state directories do not match.'
    printf '\nThe state filesystem is ready. Next: engine.\n'
  fi
  finish_changes
}

# Detect whether an existing deployment still binds the legacy single-file socket path, so moving
# the dedicated Engine to $engine_socket_dir will disconnect the running guard until runtime +
# compose recreate it.
# Returns: 0 = legacy deployment confirmed active, 1 = confirmed none (fresh install or already
# migrated), 2 = query failed (fail closed; do not treat as fresh install).
legacy_guard_active() {
  if has docker; then
    default_engine_up || return 2
    local gids mounts
    gids=$(docker_default ps -aq --filter label=com.docker.compose.service=extension-engine-guard 2>/dev/null) || return 2
    if [[ -n $gids ]]; then
      # shellcheck disable=SC2086 # one ID per word
      mounts=$(docker_default inspect --format '{{range .Mounts}}{{.Destination}} {{end}}' $gids 2>/dev/null) || return 2
      if grep -Fq '/run/extension-engine/engine.sock ' <<<"$mounts"; then
        return 0
      fi
    fi
  fi
  if [[ -n $compose_dir && -e $(env_file) ]]; then
    [[ -r $(env_file) ]] || return 2
    if grep -Eq '^[[:space:]]*(export[[:space:]]+)?CAPYBARA_EXTENSION_ENGINE_SOCKET=' "$(env_file)" &&
      ! grep -Eq '^[[:space:]]*(export[[:space:]]+)?CAPYBARA_EXTENSION_ENGINE_SOCKET_DIR=' "$(env_file)"; then
      return 0
    fi
  fi
  return 1
}

# Read-only PostgreSQL readiness check shared by check_engine_upgrade_ready and cmd_compose.
check_pg_read_only() {
  if "$bundled_postgres"; then
    local pg_id
    if ! pg_id=$(compose ps -q postgres 2>/dev/null) || [[ -z $pg_id ]]; then
      precondition 'the bundled postgres service is not running (the probe needs it)'
    fi
  else
    [[ -S $pg_socket ]] || precondition "$pg_socket is not a socket"
    pg_parent_private || precondition "$(dirname "$(dirname "$pg_socket")") must be a root-owned directory with mode 0700 (README.md)"
    if [[ -z $pg_container ]]; then
      precondition 'pass --pg-container NAME so the script can verify the socket refuses password-less logins'
    elif [[ $(docker_default inspect --format '{{.State.Running}}' "$pg_container" 2>/dev/null || true) != true ]]; then
      precondition "PostgreSQL container $pg_container is not running"
    fi
  fi
  local probe=0
  pg_passwordless || probe=$?
  case "$probe" in
    0) printf '  local socket logins require a password\n' ;;
    1) precondition 'PostgreSQL accepts local socket logins without a password (trust): set every local line in pg_hba.conf to scram-sha-256 and reload' ;;
    *) precondition "cannot confirm that local socket logins require a password: $(tr -s '\n' ' ' <<<"$pg_probe_output")" ;;
  esac
}

# Refuse before writing any Engine file or restarting dockerd when switching away from the legacy
# single-file socket would strand an already-activated guard because the release checkout, version,
# managed .env state, or PostgreSQL settings needed to complete runtime + compose are incomplete.
check_engine_upgrade_ready() {
  local legacy_rc=0
  legacy_guard_active || legacy_rc=$?
  if ((legacy_rc == 1)); then return 0; fi
  local prefix="switching to $engine_socket_dir will disconnect the running legacy guard until runtime + compose complete"
  if ((legacy_rc != 0)); then
    precondition "$prefix: cannot verify whether an active legacy guard uses the old single-file socket (Docker or .env query failed)"
    return 0
  fi
  if [[ -z $compose_dir ]]; then
    precondition "$prefix: pass --compose-dir DIR (or run from a host with $compose_env) so deployment version and PostgreSQL settings can be verified first"
    return 0
  fi
  if [[ ! -d $compose_dir || ! -f $compose_dir/compose.yaml || ! -r $(env_file) ]]; then
    precondition "$prefix: $compose_dir must contain compose.yaml and a readable .env"
    return 0
  fi
  env_markers_ok || precondition "$prefix: $(markers_message)"
  local dir rv env_ver deployed_version stripped key
  dir=${release_dir:-$(cd "$script_dir/../.." && pwd -P)}
  if [[ ! -f $dir/docker/compose.extension-isolation.yaml || ! -f $dir/docker/extension-engine-proxy/haproxy.cfg ||
    ! -f $dir/docker/isolation-host/compose.isolation-host.yaml || ! -f $dir/docker/compose.yaml ]]; then
    precondition "$prefix: release checkout $dir is missing isolation Compose files (pass --release-dir)"
  fi
  if "$bundled_postgres" && [[ ! -f $dir/docker/isolation-host/compose.isolation-postgres.yaml ]]; then
    precondition "$prefix: release checkout $dir is missing docker/isolation-host/compose.isolation-postgres.yaml (pass --release-dir)"
  fi
  rv=$(release_version "$dir")
  env_ver=$(env_value CAPYBARA_VERSION || true)
  if [[ -n $version && -n $env_ver && $version != "$env_ver" ]]; then
    precondition "$prefix: --version $version does not match CAPYBARA_VERSION=$env_ver in $(env_file)"
  fi
  deployed_version=${version:-$env_ver}
  if [[ -z $rv ]]; then
    precondition "$prefix: cannot determine release version from $dir/docker/compose.yaml"
  elif [[ -z $deployed_version ]]; then
    precondition "$prefix: CAPYBARA_VERSION is not set in $(env_file) (and --version was not passed)"
  elif [[ $rv != "$deployed_version" ]]; then
    precondition "$prefix: release files are $rv but $(env_file) runs $deployed_version; update CAPYBARA_VERSION and pre-pull images before switching the Engine"
  fi
  stripped=$(env_without_block 2>/dev/null || true)
  for key in ${env_keys//|/ }; do
    if grep -Eq "^(export[[:space:]]+)?$key=" <<<"$stripped"; then
      precondition "$prefix: $(env_file) sets $key outside the managed block; merge or remove it first"
    fi
  done
  if [[ -z $pg_socket ]]; then
    precondition "$prefix: PostgreSQL socket is not configured (pass --pg-socket/--pg-container or --bundled-postgres)"
  else
    check_pg_read_only
  fi
}

cmd_engine() {
  require_root
  read_os
  take_lock
  os_supported || precondition "unsupported OS ${os_name:-unknown} (pass --any-os to try anyway)"
  [[ -d /run/systemd/system ]] || precondition 'the host is not booted with systemd'
  if ! is_cgroup2; then precondition 'the host runs cgroup v1: run cgroup-v2 and reboot first'
  elif ! has_controllers; then precondition "cgroup v2 lacks cpu, memory or pids: $(cgroup_controllers)"; fi
  [[ $(selinux_mode) != Enforcing ]] || precondition 'SELinux is enforcing; this setup is not validated under enforcing SELinux'
  [[ -x /usr/bin/dockerd ]] || precondition '/usr/bin/dockerd not found'
  has containerd || precondition 'containerd not found'
  [[ -S /run/containerd/containerd.sock ]] || precondition 'the host containerd socket /run/containerd/containerd.sock is missing (containerd.service)'
  default_engine_up || precondition 'the default Engine at /run/docker.sock does not answer'
  local default_root=''
  default_root=$(docker_default info --format '{{.DockerRootDir}}' 2>/dev/null || true)
  if [[ -n $default_root && ( $data_root == "$default_root" || $data_root == "$default_root"/* || $default_root == "$data_root"/* ) ]]; then
    precondition "--data-root $data_root overlaps the default Engine's data root $default_root"
  fi
  mountpoint -q "$state_mount" 2>/dev/null || precondition "$state_mount is not mounted: run state first (the Engine requires it)"
  local overlaps
  overlaps=$(bridge_overlaps)
  [[ -z $overlaps ]] || precondition "$bridge_address overlaps: $(tr '\n' ' ' <<<"$overlaps")"
  check_engine_upgrade_ready

  say 'Install the tools'
  install_packages

  say 'Record the default Engine (it is not changed)'
  local default_bridge=docker0 default_index='' running_before=''
  if default_engine_up && has jq; then
    docker_default info --format '{{json .SecurityOptions}}' |
      jq -e 'all(.[]; (startswith("name=userns") or startswith("name=rootless")) | not)' >/dev/null ||
      precondition 'the default Engine must use host UIDs for the guard'
    default_id=$(docker_default info --format '{{.ID}}')
    default_bridge=$(docker_default network inspect bridge --format '{{json .Options}}' 2>/dev/null |
      jq -r '."com.docker.network.bridge.name" // "docker0"' || printf docker0)
    running_before=$(docker_default ps -q | sort)
  fi
  default_index=$(cat "/sys/class/net/$default_bridge/ifindex" 2>/dev/null || true)
  printf '  default bridge %s (ifindex %s), %s running containers\n' "$default_bridge" "${default_index:-none}" "$(grep -c . <<<"$running_before" || true)"

  say 'User namespaces'
  local max
  max=$(userns_max)
  if [[ $max == 0 ]]; then
    put_file "$sysctl_file" 0644 "# Managed by docker/isolation-host/setup.sh: the dedicated Engine uses userns-remap.
user.max_user_namespaces = 15000"
    run sysctl --load="$sysctl_file"
  else
    printf '  user.max_user_namespaces = %s\n' "$max"
  fi

  say 'Socket group, remap account and subordinate IDs'
  [[ -n $(group_gid "$engine_group") ]] || run groupadd --system "$engine_group"
  if ! id "$remap_user" >/dev/null 2>&1; then
    run useradd --system --user-group --no-create-home --home-dir /nonexistent --shell /sbin/nologin "$remap_user"
  fi
  local file range
  for file in /etc/subuid /etc/subgid; do
    [[ -e $file ]] || run install -m 0644 /dev/null "$file"
  done
  if ! has_subids /etc/subuid || ! has_subids /etc/subgid; then
    range=$(next_subid_range)
    has_subids /etc/subuid || run usermod --add-subuids "$range" "$remap_user"
    has_subids /etc/subgid || run usermod --add-subgids "$range" "$remap_user"
  fi
  if ! "$dry_run"; then
    for file in /etc/subuid /etc/subgid; do has_subids "$file" || die "Could not allocate subordinate IDs in $file."; done
    printf '  %s: subuid %s, subgid %s\n' "$remap_user" \
      "$(awk -F: -v n="$remap_user" '$1 == n { print $2 "+" $3; exit }' /etc/subuid)" \
      "$(awk -F: -v n="$remap_user" '$1 == n { print $2 "+" $3; exit }' /etc/subgid)"
  fi

  say 'Engine configuration, CPU-weighted slices and unit'
  write_host_env
  ensure_lib_parent "$data_root"
  # The marker lets rollback-engine --purge recognise this data root.
  # dockerd owns its mode and group (0710, the remapped root's GID) once it runs.
  [[ -d $data_root ]] || run install -d -m 0710 "$data_root"
  put_file "$data_root/$data_marker" 0644 "Data root of $engine_service, managed by docker/isolation-host/setup.sh."
  local restart=false reload=false
  write_slices
  put_file "$daemon_config" 0644 "$(render_daemon_json)"; "$file_changed" && restart=true
  put_file "$unit_file" 0644 "$(render_unit)"; "$file_changed" && restart=true
  if "$restart" || "$slices_changed"; then reload=true; fi
  # Recover from an interrupted earlier run that wrote daemon.json/unit_file before daemon-reload
  # or restart: also inspect systemd's loaded unit state and the live listening socket.
  if [[ -f $unit_file ]]; then
    if [[ $(systemctl show -p NeedDaemonReload --value "$engine_service" 2>/dev/null || true) == yes ]]; then
      reload=true
      restart=true
    fi
    if engine_active; then
      local loaded_preserve loaded_post loaded_slice
      loaded_preserve=$(systemctl show -p RuntimeDirectoryPreserve --value "$engine_service" 2>/dev/null || true)
      loaded_post=$(systemctl show -p ExecStartPost --value "$engine_service" 2>/dev/null || true)
      loaded_slice=$(systemctl show -p Slice --value "$engine_service" 2>/dev/null || true)
      if [[ $loaded_preserve != yes || -n $loaded_post || $loaded_slice != "$kernel_slice" ]]; then
        reload=true
        restart=true
      fi
      if [[ -f $daemon_config ]] && config_newer_than_unit "$daemon_config" "$engine_service"; then
        restart=true
      fi
      if ! "$restart"; then
        if [[ ! -S $engine_socket ]]; then
          restart=true
        elif ! engine_socket_trusted; then
          precondition "dedicated Engine socket or directory ($engine_socket_dir / $engine_socket) failed trust verification; refusing to probe or restart"
        else
          local probe_try probe_ok=false
          for probe_try in 1 2 3; do
            if engine_api /info >/dev/null 2>&1; then probe_ok=true; break; fi
            ((probe_try < 3)) && ! "$dry_run" && sleep 1
          done
          if ! "$probe_ok"; then
            precondition "dedicated Engine is active but did not answer /info on $engine_socket after 3 attempts; inspect journalctl -u $engine_service before restarting"
          fi
        fi
      fi
    fi
  fi
  if "$reload"; then run systemctl daemon-reload; fi
  apply_slices
  # Sandboxes left in the slice of earlier releases move only when the Engine restarts, also after
  # a run interrupted between writing daemon.json and restarting.
  local legacy=false
  if [[ -e $legacy_slice_file ]]; then legacy=true; restart=true; fi
  if engine_active && "$restart"; then
    printf '  the configuration changed: restarting the dedicated Engine stops its running sandboxes\n'
    run systemctl restart "$engine_service"
  fi
  if ! systemctl is-enabled --quiet "$engine_service" 2>/dev/null || ! engine_active; then
    run systemctl enable --now "$engine_service"
  fi
  # After the restart no sandbox is left in the old slice.
  if "$legacy"; then
    remove_file "$legacy_slice_file"
    run systemctl daemon-reload
    if systemctl is-active --quiet "${legacy_slice_file##*/}" 2>/dev/null; then
      run systemctl stop "${legacy_slice_file##*/}"
    fi
  fi
  if "$dry_run"; then finish_changes; return; fi
  verify_engine "$default_bridge" "$default_index" "$running_before"
}

verify_engine() {
  local default_bridge=$1 default_index=$2 running_before=$3 i running_now
  say 'Verify both Engines'
  for ((i = 0; i < 30; i++)); do [[ -S $engine_socket ]] && break; sleep 1; done
  [[ $(cat "/sys/class/net/$default_bridge/ifindex" 2>/dev/null || true) == "$default_index" ]] ||
    die "The default bridge $default_bridge changed. Check journalctl -u $engine_service and docker.service."
  running_now=$(docker_default ps -q | sort)
  [[ -z $(comm -23 <(printf '%s\n' "$running_before") <(printf '%s\n' "$running_now") | sed '/^$/d') ]] ||
    die 'A default Engine container stopped while the dedicated Engine started.'
  printf '  default bridge %s unchanged; default Engine containers still running\n' "$default_bridge"
  blocks=0
  check_slice_weights
  ((blocks == 0)) || die 'The slice CPU weights did not apply. Check systemctl status on the slices above.'
  check_engine_runtime
  ((blocks == 0)) || die "Dedicated Engine preflight failed. Check journalctl -u $engine_service."
  printf '\nThe dedicated Engine is ready. Next: runtime --runtime-digest ...\n'
}

# A real sandbox on the dedicated Engine: remapped non-root user, seccomp, cgroup v2 limits.
# Its CPU limit has the guard's shape, a 10 ms CFS period (#1519). With the systemd cgroup driver
# only systemd 242 or later holds a quota period (CPUQuotaPeriodUSec); systemd 239 (RHEL 8) keeps
# its own 100 ms and rewrites cpu.max to it on a daemon-reload. That fallback is a performance
# cost, not a security one: the sandbox's PID 1 accepts any period and checks that the quota never
# exceeds its class, and so does this probe (quota equal to its period, one CPU). `reload`
# (runtime only, which changes the host anyway) runs that daemon-reload and reads cpu.max again.
probe_sandbox() {
  local image=$1 reload=${2:-false} output cid pid path host_cpu period systemd_version keeps_period
  systemd_version=$(systemctl --version 2>/dev/null | awk 'NR == 1 { print $2 }')
  keeps_period=false
  [[ $systemd_version =~ ^[0-9]+$ ]] && ((systemd_version >= 242)) && keeps_period=true
  # The sandbox waits on its open stdin (a shell builtin), so the probe can read it from outside.
  cid=$(docker_isolated run -d -i --rm --pull never --network none --cap-drop ALL \
    --security-opt no-new-privileges --read-only --cgroupns private \
    --memory 128m --memory-swap 128m --pids-limit 32 --cpu-period 10000 --cpu-quota 10000 \
    --label com.capybara.isolation-host.probe=1 --entrypoint /bin/sh "$image" -ec 'read -r line') ||
    die "A remapped sandbox could not start. Check journalctl -u $engine_service."
  probe_fail() {
    docker_isolated rm -f "$cid" >/dev/null 2>&1 || true
    die "$1"
  }
  # One CPU: the quota equals the period, 10 ms, or systemd's 100 ms where it cannot keep 10 ms.
  cpu_ok() {
    local quota period
    read -r quota period <<<"$1"
    [[ $quota == "$period" ]] && { [[ $period == 10000 ]] || { ! "$keeps_period" && [[ $period == 100000 ]]; }; }
  }
  # shellcheck disable=SC2016 # expanded by the sandbox shell
  output=$(docker_isolated exec "$cid" /bin/sh -ec '
      id -u; cat /proc/self/uid_map; grep "^Seccomp:" /proc/self/status
      echo "memory.max $(cat /sys/fs/cgroup/memory.max)"
      echo "pids.max $(cat /sys/fs/cgroup/pids.max)"
      echo "cpu.max $(cat /sys/fs/cgroup/cpu.max)"') ||
    probe_fail "The probe sandbox could not be read. Check journalctl -u $engine_service."
  printf '%s\n' "$output" | indent
  awk '
    NR == 1 { nonroot = ($1 == 10001) }
    NR > 1 && NF == 3 && $1 == 0 && $2 > 0 && $3 > 10001 { mapped = 1 }
    $1 == "Seccomp:" && $2 == 2 { filtered = 1 }
    $1 == "memory.max" && $2 == 134217728 { memory = 1 }
    $1 == "pids.max" && $2 == 32 { pids = 1 }
    END { exit !(nonroot && mapped && filtered && memory && pids) }
  ' <<<"$output" ||
    probe_fail 'The probe did not see UID remapping, seccomp filtering and the cgroup v2 limits.'
  cpu_ok "$(awk '$1 == "cpu.max" { print $2, $3 }' <<<"$output")" ||
    probe_fail 'The probe did not see its CPU limit (one CPU) in the sandbox cpu.max.'
  pid=$(docker_isolated inspect --format '{{.State.Pid}}' "$cid") || pid=
  path=$(awk -F: '$1 == "0" { print $3 }' "/proc/$pid/cgroup" 2>/dev/null) || path=
  [[ $pid =~ ^[1-9][0-9]*$ && $path == /* && -r /sys/fs/cgroup$path/cpu.max ]] ||
    probe_fail 'The probe sandbox has no readable host cgroup.'
  # Lanes must weigh against the kernel inside capybara.slice, not against the host in system.slice.
  [[ $path == "/$(slice_cgroup "$slice")/"* ]] ||
    probe_fail "The probe sandbox runs in the cgroup $path, not below /$(slice_cgroup "$slice"): $daemon_config needs \"cgroup-parent\": \"$slice\" (run engine: it rewrites the file and restarts the Engine)."
  printf '  probe cgroup %s\n' "$path"
  if "$keeps_period"; then
    period=$(systemctl show "${path##*/}" -p CPUQuotaPeriodUSec --value 2>/dev/null) || period=
    [[ $period == 10ms ]] ||
      probe_fail "systemd $systemd_version keeps no 10 ms CPU quota period for sandboxes (CPUQuotaPeriodUSec=${period:-unset})."
  else
    warn "systemd ${systemd_version:-unknown} cannot keep a sandbox's 10 ms CPU quota period (242 or later can): after a daemon-reload sandboxes run with 100 ms periods, so a lane that spends its quota early can pause up to about 50 ms instead of 5 ms. CPU limits are unchanged."
  fi
  if "$reload"; then
    run systemctl daemon-reload
    host_cpu=$(cat "/sys/fs/cgroup$path/cpu.max" 2>/dev/null) || host_cpu=
    cpu_ok "$host_cpu" ||
      probe_fail "The sandbox CPU limit changed to cpu.max=${host_cpu:-unreadable} after a daemon-reload."
  fi
  docker_isolated rm -f "$cid" >/dev/null 2>&1 || true
  printf '  probe: UID 10001 remapped, seccomp filtering, memory/pids/cpu limits applied%s\n' \
    "$("$reload" && echo ', CPU limit kept across a daemon-reload')"
}

cmd_runtime() {
  require_root
  take_lock
  [[ -n $runtime_digest ]] || die 'Pass --runtime-digest with the reviewed image index digest.'
  resolve_version
  resolve_image_prefix
  local ref="${image_prefix}capybara-extension-runtime:$version@sha256:$runtime_digest" id
  say "Load $ref"
  engine_active || precondition "$engine_service is not running: run state and engine first"
  id=$(runtime_value IMAGE_ID)
  if [[ $(runtime_value VERSION) == "$version" && $(runtime_value DIGEST) == "$runtime_digest" && -n $id ]] &&
    engine_active && docker_isolated image inspect "$id" >/dev/null 2>&1; then
    printf '  already loaded as %s\n' "$id"
    if ! "$dry_run"; then say 'Probe a sandbox'; probe_sandbox "$id" true; fi
    finish_changes
    return
  fi
  if "$dry_run"; then
    if [[ $image_source == default ]]; then
      run docker --host unix:///run/docker.sock pull "$ref"
      printf '  would run: docker --host unix:///run/docker.sock save %q | docker --host unix://%s load\n' "$ref" "$engine_socket"
    else
      run docker --host "unix://$engine_socket" pull "$ref"
    fi
    put_file "$runtime_env" 0644 "VERSION=$version
DIGEST=$runtime_digest
IMAGE_ID=<the image ID the dedicated Engine reports>"
    printf '  would probe a sandbox from the image on the dedicated Engine\n'
    finish_changes
    return
  fi
  if [[ $image_source == default ]]; then
    printf '  + docker pull on the default Engine, verified by digest\n'
    docker_default pull "$ref"
    id=$(docker_default image inspect "$ref" --format '{{.Id}}')
    [[ $id =~ ^sha256:[0-9a-f]{64}$ ]] || die 'Could not read the image ID on the default Engine.'
    printf '  + docker save | docker load into the dedicated Engine (the image ID is the config digest)\n'
    docker_default save "$ref" | docker_isolated load
    docker_isolated image inspect "$id" >/dev/null || die "The dedicated Engine did not load $id."
  else
    docker_isolated pull "$ref"
    id=$(docker_isolated image inspect "$ref" --format '{{.Id}}')
  fi
  [[ $id =~ ^sha256:[0-9a-f]{64}$ ]] || die 'Could not read the runtime image ID.'
  [[ $(docker_isolated image inspect "$id" --format '{{.Os}} {{len .Config.Volumes}}') == 'linux 0' ]] ||
    die 'The runtime image must be a Linux image without declared volumes.'
  printf '  image ID on the dedicated Engine: %s\n' "$id"
  say 'Probe a sandbox'
  probe_sandbox "$id" true
  put_file "$runtime_env" 0644 "VERSION=$version
DIGEST=$runtime_digest
IMAGE_ID=$id"
  printf '\nThe runtime image is ready. Next: compose --compose-dir DIR.\n'
}

copy_release_file() { # relative source, destination
  local source="$release_dir/$1" target="$compose_dir/$2"
  if "$dry_run" && [[ ! -e $target ]]; then
    changes=$((changes + 1))
    printf '  would copy %s to %s (mode 0644)\n' "$source" "$target"
    return
  fi
  put_file "$target" 0644 "$(<"$source")"
}

# The overlays the isolated model loads, in order.
isolation_files=()
set_isolation_files() {
  isolation_files=(compose.yaml)
  [[ -f $compose_dir/compose.override.yaml ]] && isolation_files+=(compose.override.yaml)
  isolation_files+=(compose.extension-isolation.yaml compose.isolation-host.yaml)
  if "$bundled_postgres"; then isolation_files+=(compose.isolation-postgres.yaml); fi
}
staged_env() { printf '%s/.env.isolation' "$compose_dir"; }
# The isolated model with explicit files and env files: it works before .env is activated and
# ignores a COMPOSE_FILE that is not ours.
compose_isolation() {
  local args=() file
  for file in "${isolation_files[@]}"; do args+=(-f "$file"); done
  compose --env-file .env --env-file .env.isolation "${args[@]}" --profile extension-isolation "$@"
}

# Refuse a .env whose managed markers are unbalanced: a rewrite would drop the lines after BEGIN.
env_markers_ok() {
  [[ -r $(env_file) ]] || return 0
  awk -v b="$env_begin" -v e="$env_end" '
    index($0, b) == 1 { if (open) bad = 1; open = 1; n++ }
    index($0, e) == 1 { if (!open) bad = 1; open = 0 }
    END { exit (bad || open || n > 1) }' "$(env_file)"
}
markers_message() { printf "%s has unbalanced or repeated '%s' / '%s' markers; fix them by hand" "$(env_file)" "$env_begin" "$env_end"; }
check_env_markers() { env_markers_ok || die "$(markers_message)."; }

# The deployment must run from this directory with the default files (or ours): a -f or -p
# invocation would ignore COMPOSE_FILE and the script would act on another model.
check_deployment_labels() {
  local report=${1:-precondition}
  has docker || return 0
  local project rows wd files name file allowed
  project=$(compose_project || true)
  rows=$(docker_default ps --filter label=com.docker.compose.service=api \
    --format '{{.Label "com.docker.compose.project"}}|{{.Label "com.docker.compose.project.working_dir"}}|{{.Label "com.docker.compose.project.config_files"}}' 2>/dev/null || true)
  if [[ -z $rows ]]; then
    info "no running api container; cannot confirm how the deployment is started"
    return 0
  fi
  allowed=' compose.yaml compose.override.yaml compose.extension-isolation.yaml compose.isolation-host.yaml compose.isolation-postgres.yaml '
  local mismatch=false
  flag() { mismatch=true; "$report" "$@"; }
  while IFS='|' read -r name wd files; do
    if [[ $wd != "$compose_dir" ]]; then
      [[ $name != "$project" ]] && continue
      flag "project $name runs api from $wd, not $compose_dir"
      continue
    fi
    [[ $name == "$project" ]] || flag "api in $compose_dir runs as project $name, but the files there name $project (started with -p?)"
    for file in ${files//,/ }; do
      [[ $(dirname "$file") == "$compose_dir" && $allowed == *" $(basename "$file") "* ]] ||
        flag "api was started with $file; this script assumes the default files in $compose_dir"
    done
  done <<<"$rows"
  "$mismatch" || ok "api runs as project ${project:-?} from $compose_dir with the default files"
}

# Whether the PostgreSQL socket accepts a superuser login without a password. 0: refused,
# 1: accepted, 2: unknown (pg_probe_output says why). It runs psql inside the server's container.
pg_probe_output=''
pg_passwordless() {
  # shellcheck disable=SC2016 # expanded inside the container
  local probe='psql -X -w -h /var/run/postgresql -U "${POSTGRES_USER:-postgres}" -d postgres -Atc "select 1"'
  if "$bundled_postgres"; then
    pg_probe_output=$(compose exec -T -u postgres postgres sh -c "$probe" 2>&1) && return 1
  elif [[ -n $pg_container ]]; then
    pg_probe_output=$(docker_default exec -u postgres "$pg_container" sh -c "$probe" 2>&1) && return 1
  else
    pg_probe_output='no container to probe (pass --pg-container NAME)'
    return 2
  fi
  grep -Eq 'no password supplied|password authentication failed' <<<"$pg_probe_output" && return 0
  return 2
}
# The published socket directory's parent must be root-only, so only bind mounts reach it.
pg_parent_private() {
  [[ $(stat -c '%u %a' "$(dirname "$(dirname "$pg_socket")")" 2>/dev/null) =~ ^0\ [0-7]00$ ]]
}

cmd_compose() {
  require_root
  take_lock
  [[ -n $compose_dir ]] || die 'Pass --compose-dir.'
  compose_dir=$(cd "$compose_dir" && pwd -P) || die "No directory $compose_dir."
  [[ -f $compose_dir/compose.yaml && -r $(env_file) ]] || die "$compose_dir needs compose.yaml and a readable .env."
  [[ -n $pg_socket ]] || die 'Pass --pg-socket PATH (with --pg-container NAME) or --bundled-postgres.'
  check_env_markers
  resolve_release_dir
  resolve_version
  local rv
  rv=$(release_version)
  [[ $rv == "$version" ]] || die "The release files are $rv but the deployment runs $version. Use --release-dir with a checkout of v$version."
  has jq || precondition 'jq is required (state and engine install it)'
  compose_version_ok || precondition 'docker compose 2.23 or newer is required'
  local stripped key
  stripped=$(env_without_block)
  for key in ${env_keys//|/ }; do
    ! grep -Eq "^(export[[:space:]]+)?$key=" <<<"$stripped" || die "$(env_file) sets $key outside the managed block; merge it by hand first."
  done
  local digest id gid
  digest=$(runtime_value DIGEST)
  id=$(runtime_value IMAGE_ID)
  if [[ $(runtime_value VERSION) != "$version" || ! $digest =~ ^[0-9a-f]{64}$ || ! $id =~ ^sha256:[0-9a-f]{64}$ ]]; then
    precondition "run runtime for version $version first ($runtime_env)"
    digest='<runtime digest>' id='<runtime image ID>'
  fi
  [[ -z $runtime_digest || $runtime_digest == "$digest" || $digest == '<runtime digest>' ]] || die "--runtime-digest differs from $runtime_env."
  gid=$(group_gid "$engine_group")
  if ! engine_socket_trusted; then
    precondition "the dedicated Engine socket directory ($engine_socket_dir) or socket ($engine_socket) is not ready: run engine first"
    gid=${gid:-'<engine socket GID>'}
  fi
  [[ $(owner_mode "$state_dir/stage" || true) == "$guard_uid:$kernel_gid 2770" ]] || precondition 'the state directories are missing: run state first'
  check_deployment_labels

  say 'PostgreSQL socket'
  if "$bundled_postgres"; then
    ensure_dir "$pg_parent" 0700 0 0
    ensure_parent "$pg_dir"
  fi
  check_pg_read_only
  say 'Database roles'
  check_db_roles

  # When upgrading an already-activated deployment from legacy CAPYBARA_EXTENSION_ENGINE_SOCKET,
  # add CAPYBARA_EXTENSION_ENGINE_SOCKET_DIR inside the managed .env block (keeping the legacy
  # variable) before replacing compose.extension-isolation.yaml, so ordinary 'docker compose config'
  # stays parseable with the same project name across every interruption point.
  if env_block_present &&
    grep -Eq '^[[:space:]]*CAPYBARA_EXTENSION_ENGINE_SOCKET=' "$(env_file)" &&
    ! grep -Eq '^[[:space:]]*CAPYBARA_EXTENSION_ENGINE_SOCKET_DIR=' "$(env_file)"; then
    say "Add CAPYBARA_EXTENSION_ENGINE_SOCKET_DIR to $(env_file) before updating overlays"
    local transitional
    transitional=$(awk -v e="$env_end" -v line="CAPYBARA_EXTENSION_ENGINE_SOCKET_DIR=$engine_socket_dir" '
      index($0, e) == 1 { print line }
      { print }' "$(env_file)")
    write_env "$transitional"
  fi

  say "Install the release's isolation overlays in $compose_dir"
  ensure_parent "$compose_dir/extension-engine-proxy"
  copy_release_file docker/compose.extension-isolation.yaml compose.extension-isolation.yaml
  copy_release_file docker/extension-engine-proxy/haproxy.cfg extension-engine-proxy/haproxy.cfg
  copy_release_file docker/isolation-host/compose.isolation-host.yaml compose.isolation-host.yaml
  if "$bundled_postgres"; then
    copy_release_file docker/isolation-host/compose.isolation-postgres.yaml compose.isolation-postgres.yaml
  fi
  set_isolation_files

  say "Stage the settings in $(staged_env) (Compose does not read it on its own)"
  local settings
  settings="# Managed by docker/isolation-host/setup.sh: the isolated tier's settings, staged.
CAPYBARA_EXTENSION_GUARD_DIGEST=$digest
CAPYBARA_EXTENSION_RUNTIME_IMAGE_ID=$id
CAPYBARA_EXTENSION_ENGINE_SOCKET_DIR=$engine_socket_dir
CAPYBARA_EXTENSION_ENGINE_SOCKET_GID=$gid
CAPYBARA_EXTENSION_ENGINE_STATE_DIRECTORY=$state_dir
CAPYBARA_EXTENSION_POSTGRES_SOCKET=$pg_socket
CAPYBARA_EXTENSION_POSTGRES_SOCKET_DIR=$(dirname "$pg_socket")"
  put_file "$(staged_env)" 0600 "$settings"
  ensure_dir "$config_dir" 0755 0 0
  put_file "$compose_env" 0644 "# Managed by docker/isolation-host/setup.sh: the deployment later phases use.
COMPOSE_DIR=$compose_dir
PG_SOCKET=$pg_socket
PG_CONTAINER=$pg_container
BUNDLED_POSTGRES=$bundled_postgres"

  if "$activate"; then
    say "Activate: write the managed block in $(env_file)"
    local block
    block="$env_begin (docker/isolation-host/setup.sh; rollback-compose removes it)
COMPOSE_FILE=$(IFS=:; printf '%s' "${isolation_files[*]}")
COMPOSE_PROFILES=extension-isolation
$(sed 1d <<<"$settings")
$env_end"
    write_env "$(printf '%s\n%s' "$stripped" "$block" | sed '/./,$!d')"
  fi

  if "$dry_run"; then
    local project
    project=$(compose_project || true)
    project=${project:-<project>}
    if "$start_proxy"; then
      changes=$((changes + 1))
      printf '  would, on the default Engine: pull the guard image (capybara-extension-runtime:%s@sha256:%s) and HAProxy,\n' "$version" "$digest"
      printf '    create the internal networks %s_extension-engine and %s_extension-engine-backend,\n' "$project" "$project"
      printf '    start extension-engine-guard and (re)create extension-engine-proxy\n'
    fi
    finish_changes
    return
  fi
  say 'Validate the isolated Compose model'
  compose_isolation config --quiet || die "docker compose config failed for the isolated model in $compose_dir."
  compose_isolation config --format json | jq -e --arg stage "$state_dir/stage" --arg pg "$pg_socket" --arg sockdir "$engine_socket_dir" '
    .services as $s | ["api", "worker", "gateway"] | all(. as $r |
      $s[$r].environment.CAPYBARA_EXTENSION_HOST__ISOLATION__SOCKET_DIR == $stage and
      $s[$r].environment.CAPYBARA_EXTENSION_HOST__ISOLATION__POSTGRES_SOCKET == $pg and
      ($s[$r].networks | has("extension-engine"))) and
    ($s["extension-engine-guard"].volumes | any(.source == $sockdir and .target == "/run/extension-engine" and .read_only == true))' >/dev/null ||
    die 'The serving roles or guard do not carry the isolation settings.'
  printf '  serving roles: extension-engine network, staging bind, PostgreSQL socket and isolation config\n'
  if "$start_proxy"; then
    say 'Start the guard and HAProxy (the serving roles are not recreated)'
    compose_isolation up -d extension-engine-guard
    # HAProxy is stateless; recreate it so a rerun never keeps a container with an older config.
    compose_isolation up -d --no-deps --force-recreate extension-engine-proxy
    verify_proxy
  fi
  if "$activate"; then
    cat <<NEXT

Activated. The next 'docker compose up -d' in $compose_dir recreates api, worker and gateway
on the isolated tier$("$bundled_postgres" && printf ' and recreates postgres with its published socket'). Run it only inside the isolation window of
docs/deploy/release.md (Extension isolation promotion): fence, run init, start, run the two-org
canaries, then preflight --compose-dir $compose_dir.
NEXT
  else
    cat <<NEXT

Staged: the overlays and $(staged_env) are in place and the guard and HAProxy run, but .env is
unchanged, so routine 'docker compose' commands keep the serving roles as they are. In the
isolation window, run this phase again with --activate, then 'docker compose up -d'.
NEXT
  fi
}

write_env() {
  local content=$1 target tmp backup_base candidate seq
  target=$(env_file)
  if [[ $(<"$target") == "$content" ]]; then printf '  %s unchanged\n' "$target"; return; fi
  if "$dry_run"; then
    changes=$((changes + 1))
    printf '  would rewrite %s (backup first); new managed block:\n' "$target"
    awk -v b="$env_begin" -v e="$env_end" 'index($0, b) == 1 { p = 1 } p { print } index($0, e) == 1 { p = 0 }' <<<"$content" | indent
    return
  fi
  if [[ -z $env_backup_path ]]; then
    backup_base="$target.bak-isolation-$(date +%Y%m%d-%H%M%S)"
    candidate=$backup_base
    seq=1
    while ! (umask 077 && set -C && : >"$candidate") 2>/dev/null; do
      candidate="${backup_base}-${seq}"
      seq=$((seq + 1))
      ((seq <= 1000)) || die "Failed to allocate a unique backup path for $target."
    done
    cp -p -- "$target" "$candidate"
    env_backup_path=$candidate
  fi
  tmp=$(mktemp "$compose_dir/.env.XXXXXX")
  printf '%s\n' "$content" >"$tmp"
  chmod --reference="$target" "$tmp"
  chown --reference="$target" "$tmp"
  mv -f "$tmp" "$target"
  printf '  + rewrote %s (backup %s)\n' "$target" "$env_backup_path"
}

verify_proxy() {
  local proxy ip
  proxy=$(compose_isolation ps -q extension-engine-proxy)
  [[ -n $proxy ]] || die 'HAProxy is not running.'
  ip=$(docker_default inspect "$proxy" --format '{{json .NetworkSettings.Networks}}' |
    jq -er 'to_entries[] | select(.key | endswith("_extension-engine")) | .value.IPAddress | select(. != "")') ||
    die 'HAProxy has no address on the extension-engine network.'
  # The guard refuses requests without an owner header (64 hex characters, like the kernel's).
  # RHEL 8's curl 7.61 has no --retry-all-errors, so retry here while the guard starts.
  local attempt owner
  owner=$(od -An -N32 -tx1 /dev/urandom | tr -d ' \n')
  for ((attempt = 1; ; attempt++)); do
    curl --noproxy '*' -fsS --max-time 15 -H "x-capybara-extension-owner: $owner" \
      "http://$ip:2375/v1.44/info" >/dev/null 2>&1 && break
    ((attempt < 10)) || die 'HAProxy cannot reach the guard. Check the extension-engine-guard container logs.'
    sleep 2
  done
  printf '  HAProxy at %s reaches the guard and the dedicated Engine\n' "$ip"
}

# Whether a running Compose service's containers sit in their slice (README.md, CPU weights). The
# path comes from the container's first process, so it shows where the kernel really schedules it.
check_service_cgroup() { # service slice strict
  local service=$1 want strict=$3 id ids pid path
  want="/$(slice_cgroup "$2")/"
  ids=$(compose_isolation ps -q --status running "$service" 2>/dev/null || true)
  [[ -n $ids ]] || { info "$service is not running"; return 0; }
  for id in $ids; do
    pid=$(docker_default inspect --format '{{.State.Pid}}' "$id" 2>/dev/null || true)
    path=''
    [[ $pid =~ ^[1-9][0-9]*$ ]] && path=$(awk -F: '$1 == "0" { print $3 }' "/proc/$pid/cgroup" 2>/dev/null || true)
    if [[ $path == "$want"* ]]; then
      ok "$service runs in $2"
    elif "$strict"; then
      block "$service runs in the cgroup ${path:-unknown}, not below $want: recreate it with the overlays (docker compose up -d), and check that the default Engine uses the systemd cgroup driver"
    else
      info "$service runs in ${path:-an unknown cgroup}; it moves to $2 when recreated after activation"
    fi
  done
}

cmd_preflight() {
  [[ $EUID -eq 0 ]] || die 'Run preflight as root.'
  engine_socket_ok=false
  printf 'Capybara isolated extension host preflight\n'
  section 'cgroup v2'
  if is_cgroup2 && has_controllers; then ok "cgroup v2 with $(cgroup_controllers)"
  else block "cgroup v2 with cpu, memory and pids is required ($(cgroup_fs): $(cgroup_controllers))"; fi
  section 'CPU weights'
  check_slice_weights
  section 'Dedicated Engine'
  local engine_blocks_before=$blocks engine_trusted=false
  if engine_active; then
    check_engine_runtime
    ((blocks == engine_blocks_before)) && engine_trusted=true
  else
    block "$engine_service is not running"
  fi
  section 'State filesystem'
  local backing
  if backing=$(loop_backing) && [[ $backing == "$state_image" ]]; then
    ok "$(findmnt -n -M "$state_mount" -o TARGET,SOURCE,FSTYPE,SIZE | tr -s ' ') backed by $state_image"
    df -hT "$state_mount" | indent
    check_state_dirs
  else block "$state_mount is not the managed loop filesystem"; fi
  section 'Runtime image'
  local id
  id=$(runtime_value IMAGE_ID)
  if ! "$engine_trusted"; then
    block 'skipping runtime image inspection because the dedicated Engine socket or runtime check failed'
  elif [[ -n $id ]] && engine_active && docker_isolated image inspect "$id" >/dev/null 2>&1; then
    if check_runtime_image_spec "$id"; then
      ok "$id"
      ((blocks)) || probe_sandbox "$id"
    fi
  else block 'the runtime image is not loaded (runtime)'; fi
  if [[ -n $compose_dir ]]; then
    section "Compose deployment $compose_dir"
    compose_dir=$(cd "$compose_dir" && pwd -P)
    if [[ -f $(staged_env) ]]; then
      set_isolation_files
      if env_block_present; then ok 'activated: the managed .env block is present'
      else info 'staged, not activated: .env is unchanged (compose --activate in the window)'; fi
      local guard
      guard=$(compose_isolation ps -q --status running extension-engine-guard 2>/dev/null || true)
      if [[ -n $guard ]]; then ok 'guard running'; verify_proxy; else block 'the guard is not running'; fi
      local probe=0
      pg_passwordless || probe=$?
      case "$probe" in
        0) ok 'PostgreSQL local socket logins require a password' ;;
        1) block 'PostgreSQL accepts local socket logins without a password' ;;
        *) block "cannot confirm that PostgreSQL local socket logins require a password: $(tr -s '\n' ' ' <<<"$pg_probe_output")" ;;
      esac
      local role env
      for role in api worker gateway; do
        env=$(compose_isolation ps -q "$role" 2>/dev/null | head -n 1 || true)
        [[ -n $env ]] || { info "$role is not running"; continue; }
        env=$(docker_default inspect "$env" --format '{{json .Config.Env}}' |
          jq -r 'map(select(startswith("CAPYBARA_EXTENSION_HOST__ISOLATION__"))) | join(" ")')
        if [[ -n $env ]]; then ok "$role: $env"; else info "$role runs without isolation (recreate it in the window)"; fi
      done
      # The guard and HAProxy run from the overlay since the compose phase; the serving roles and
      # the data services move into their slices when they are recreated after activation.
      local strict entry service
      for entry in extension-engine-guard:$kernel_slice extension-engine-proxy:$kernel_slice api:$kernel_slice \
        worker:$kernel_slice gateway:$kernel_slice postgres:$data_slice valkey:$data_slice; do
        service=${entry%%:*}
        strict=false
        [[ $service == extension-engine-* ]] && strict=true
        env_block_present && strict=true
        check_service_cgroup "$service" "${entry#*:}" "$strict"
      done
    else block "$(staged_env) is missing (compose)"; fi
  fi
  printf '\nPreflight: %d blocking, %d to change, %d warnings.\n' "$blocks" "$todos" "$warns"
  ((blocks == 0 && todos == 0)) || exit 2
}

# ---------------------------------------------------------------------------------------------
# Rollback.

# Default Engine containers that bind anything on the state filesystem.
state_users() {
  has docker || return 0
  local ids
  ids=$(docker_default ps -aq 2>/dev/null || true)
  [[ -n $ids ]] || return 0
  # shellcheck disable=SC2086 # one ID per word
  docker_default inspect --format '{{.Name}}{{range .Mounts}} {{.Source}}{{end}}' $ids 2>/dev/null |
    awk -v m="$state_mount/" '{ for (i = 2; i <= NF; i++) if (index($i "/", m) == 1) { sub(/^\//, "", $1); printf "%s ", $1; break } }' || true
}

guard_running() {
  has docker || return 1
  [[ -n $(docker_default ps -q --filter label=com.docker.compose.service=extension-engine-guard 2>/dev/null) ]]
}

# The last purge removes the recorded layout once neither the Engine nor the mount unit remains.
forget_host_env() {
  if [[ ! -e $unit_file && ! -e /etc/systemd/system/$(state_mount_unit) ]]; then
    remove_file "$host_env"
    [[ ! -d $config_dir ]] || run rmdir --ignore-fail-on-non-empty "$config_dir"
  fi
}

cmd_rollback_compose() {
  require_root
  take_lock
  [[ -n $compose_dir ]] || die 'Pass --compose-dir.'
  compose_dir=$(cd "$compose_dir" && pwd -P) || die "No directory $compose_dir."
  check_env_markers
  local project='' ids
  project=$(compose_project || true)
  say 'Stop and remove the guard and HAProxy'
  ids=$(docker_default ps -aq --filter "label=com.docker.compose.project=${project:-capybara}" \
    --filter label=com.docker.compose.service=extension-engine-guard 2>/dev/null || true)
  ids+=" $(docker_default ps -aq --filter "label=com.docker.compose.project=${project:-capybara}" \
    --filter label=com.docker.compose.service=extension-engine-proxy 2>/dev/null || true)"
  if [[ -n ${ids// /} ]]; then
    # shellcheck disable=SC2086 # one ID per word
    run docker --host unix:///run/docker.sock rm -f $ids
  else
    printf '  neither runs\n'
  fi
  if env_block_present; then
    say "Remove the managed block from $(env_file)"
    write_env "$(env_without_block)"
  fi
  say 'Remove the staged settings and the overlays'
  local file
  for file in .env.isolation compose.isolation-host.yaml compose.isolation-postgres.yaml compose.extension-isolation.yaml extension-engine-proxy/haproxy.cfg; do
    remove_file "$compose_dir/$file"
  done
  [[ ! -d $compose_dir/extension-engine-proxy ]] || run rmdir --ignore-fail-on-non-empty "$compose_dir/extension-engine-proxy"
  remove_file "$compose_env"
  local backups
  backups=$(find "$compose_dir" -maxdepth 1 -name '.env.bak-isolation-*' -printf '%f ' 2>/dev/null || true)
  [[ -z $backups ]] || printf '  .env backups kept (they hold secrets; delete them when no longer needed): %s\n' "$backups"
  cat <<NEXT

In the window, recreate the serving roles without isolation (the rollback gate in
docs/deploy/release.md): cd $compose_dir && docker compose up -d
Then remove the two private networks the overlay created:
  docker network rm ${project:-<project>}_extension-engine ${project:-<project>}_extension-engine-backend
NEXT
  finish_changes
}

# Whether nothing runs in a slice's cgroup or below it (a slice that never started has none).
slice_empty() {
  local dir
  dir=/sys/fs/cgroup/$(slice_cgroup "$1")
  [[ ! -d $dir ]] || [[ -z $(find "$dir" -name cgroup.procs -exec cat {} + 2>/dev/null) ]]
}

# Drop the slices' runtime weights and caps (set-property --runtime) and stop the empty ones,
# innermost first. A slice that still holds something keeps running until it empties or the host
# reboots; stopping it would stop what runs inside.
stop_empty_slices() { # [unit...] (default: all four, innermost first)
  local unit units=("$@")
  ((${#units[@]})) || units=("$slice" "$kernel_slice" "$data_slice" "$top_slice")
  for unit in "${units[@]}"; do
    systemctl is-active --quiet "$unit" 2>/dev/null || continue
    if slice_empty "$unit"; then
      # Nothing to revert is not a failure (systemd 239 may report a unit whose file is gone).
      run systemctl revert "$unit" || true
      run systemctl stop "$unit"
    else
      printf '  %s still holds processes; it stops when they end or at the next boot\n' "$unit"
    fi
  done
}

# Check whether any mount exists at or under $1 (or only at $1 itself when $2 == "root").
# Returns 0 when confirmed mount-free, 1 when a matching mount exists, and 2 when findmnt fails.
mounts_at_or_under_status() {
  local root=${1%/} scope=${2:-all} mounts
  [[ -n $root ]] || root=/
  has findmnt || return 2
  mounts=$(findmnt -rn -o TARGET 2>/dev/null) || return 2
  if [[ $scope == root ]]; then
    if [[ -n $(awk -v r="$root" '$0 == r { print; exit }' <<<"$mounts") ]]; then return 1; fi
  else
    if [[ -n $(awk -v r="$root" '$0 == r || index($0, r "/") == 1 { print; exit }' <<<"$mounts") ]]; then
      return 1
    fi
  fi
  return 0
}

# Remove only empty managed socket/runtime directories after confirming the service is stopped,
# no processes remain, no mounts exist at or under the runtime root, and ownership matches.
# Never delete files or sockets inside the runtime directory; leave non-empty, mounted, or
# unverifiable paths intact with a warning.
cleanup_engine_runtime_dir() {
  local runtime_root=$engine_runtime_dir gid dir_om root_om listing state cg procs p content
  local mount_rc=0 socket_dir_removed=false
  [[ -e $runtime_root || -L $runtime_root ]] || return 0
  if [[ -L $runtime_root || ! -d $runtime_root ]]; then
    warn "$runtime_root is not a regular directory; leaving it untouched"
    return 0
  fi
  if ! "$dry_run"; then
    if ! state=$(systemctl show -p ActiveState --value "$engine_service" 2>/dev/null) || [[ -z $state ]]; then
      warn "cannot verify $engine_service state; leaving $runtime_root untouched"
      return 0
    fi
    if [[ $state != inactive && $state != failed ]]; then
      warn "$engine_service is $state; leaving $runtime_root untouched"
      return 0
    fi
    if ! cg=$(systemctl show -p ControlGroup --value "$engine_service" 2>/dev/null); then
      warn "cannot verify $engine_service cgroup; leaving $runtime_root untouched"
      return 0
    fi
    procs=/sys/fs/cgroup/$(slice_cgroup "$kernel_slice")/$engine_service/cgroup.procs
    for p in ${cg:+"/sys/fs/cgroup$cg/cgroup.procs"} "$procs"; do
      [[ -e $p ]] || continue
      if ! content=$(cat "$p" 2>/dev/null); then
        warn "cannot read $p; leaving $runtime_root untouched"
        return 0
      fi
      if [[ -n ${content//[[:space:]]/} ]]; then
        warn "processes still remain in $p; leaving $runtime_root untouched"
        return 0
      fi
    done
  fi
  mounts_at_or_under_status "$runtime_root" || mount_rc=$?
  if ((mount_rc == 1)); then
    warn "mounts remain at or under $runtime_root; leaving it untouched"
    return 0
  elif ((mount_rc != 0)); then
    warn "cannot verify mounts at or under $runtime_root (findmnt failed); leaving it untouched"
    return 0
  fi
  if [[ -e $engine_socket_dir || -L $engine_socket_dir ]]; then
    gid=$(group_gid "$engine_group")
    if [[ -z $gid ]]; then
      warn "group $engine_group not found; leaving $engine_socket_dir untouched"
      return 0
    fi
    if [[ -L $engine_socket_dir || ! -d $engine_socket_dir ]]; then
      warn "$engine_socket_dir is not a regular directory; leaving it untouched"
      return 0
    fi
    if ! dir_om=$(owner_mode "$engine_socket_dir" 2>/dev/null) || [[ ${dir_om% *} != "0:$gid" ]]; then
      warn "$engine_socket_dir has unexpected ownership (${dir_om:-unknown}); leaving it untouched"
      return 0
    fi
    if ! listing=$(LC_ALL=C ls -1A "$engine_socket_dir" 2>/dev/null); then
      warn "cannot list $engine_socket_dir; leaving it untouched"
      return 0
    fi
    if [[ -z $listing ]]; then
      run rmdir -- "$engine_socket_dir"
      socket_dir_removed=true
    else
      warn "$engine_socket_dir is not empty; leaving $runtime_root untouched"
      return 0
    fi
  fi
  if ! root_om=$(owner_mode "$runtime_root" 2>/dev/null) || [[ ${root_om% *} != "0:0" ]]; then
    warn "$runtime_root has unexpected ownership (${root_om:-unknown}); leaving it untouched"
    return 0
  fi
  if ! listing=$(LC_ALL=C ls -1A "$runtime_root" 2>/dev/null); then
    warn "cannot list $runtime_root; leaving it untouched"
    return 0
  fi
  if [[ -z $listing ]] || { "$dry_run" && "$socket_dir_removed" && [[ $listing == "$(basename "$engine_socket_dir")" ]]; }; then
    run rmdir -- "$runtime_root"
  else
    warn "$runtime_root is not empty; leaving it untouched"
  fi
}

cmd_rollback_engine() {
  require_root
  take_lock
  ! guard_running || die 'The guard still runs on the default Engine: run rollback-compose first.'
  local purge_data_root=''
  if "$purge" && [[ -e $data_root || -L $data_root ]]; then
    [[ ! -L $data_root ]] || die "Refusing to purge symlink $data_root."
    [[ -d $data_root ]] || die "$data_root is not a directory; refusing to delete it."
    local canonical_data_root
    canonical_data_root=$(realpath -e -- "$data_root" 2>/dev/null) ||
      die "Cannot resolve $data_root with realpath; refusing to delete it."
    [[ $canonical_data_root == "$data_root" ]] ||
      die "Refusing to purge non-canonical data root $data_root (resolves to $canonical_data_root); pass the canonical path."
    purge_data_root=$canonical_data_root
    # Refuse before changing anything: the purge deletes this directory tree.
    [[ -f $purge_data_root/$data_marker ]] || compgen -G "$purge_data_root/[0-9]*.[0-9]*" >/dev/null ||
      die "$purge_data_root has no $data_marker and no remap directory; refusing to delete it."
    local default_root=''
    default_root=$(docker_default info --format '{{.DockerRootDir}}' 2>/dev/null || true)
    if [[ -n $default_root && ( $purge_data_root == "$default_root" || $purge_data_root == "$default_root"/* || $default_root == "$purge_data_root"/* ) ]]; then
      die "$purge_data_root overlaps the default Engine's data root $default_root; refusing to delete it."
    fi
    if ! "$dry_run"; then
      local pre_mount_rc=0 pre_scope=all
      engine_active && pre_scope=root
      mounts_at_or_under_status "$purge_data_root" "$pre_scope" || pre_mount_rc=$?
      if ((pre_mount_rc == 1)); then
        die "Mount(s) remain at or under $purge_data_root; unmount them or reboot, then rerun."
      elif ((pre_mount_rc != 0)); then
        die "Cannot verify mounts at or under $purge_data_root (findmnt failed); refusing to delete it."
      fi
    fi
  fi
  say 'Remove extension sandboxes and stop the dedicated Engine'
  if engine_active; then
    local sandboxes
    sandboxes=$(docker_isolated ps -aq 2>/dev/null || true)
    if [[ -n $sandboxes ]]; then
      # shellcheck disable=SC2086 # one ID per word
      run docker --host "unix://$engine_socket" rm -f $sandboxes
    fi
  fi
  if systemctl is-enabled --quiet "$engine_service" 2>/dev/null || engine_active; then
    run systemctl disable --now "$engine_service"
  fi
  # KillMode=process can leave the Engine's containerd behind; stop what remains in its cgroup.
  local procs pids wait_i
  procs=/sys/fs/cgroup/$(slice_cgroup "$kernel_slice")/$engine_service/cgroup.procs
  if [[ -r $procs ]]; then
    pids=$(tr '\n' ' ' <"$procs")
    if [[ -n ${pids// /} ]]; then
      # shellcheck disable=SC2086 # one PID per word
      run kill -TERM $pids
      if ! "$dry_run"; then
        for ((wait_i = 0; wait_i < 20; wait_i++)); do
          [[ ! -r $procs || -z $(tr -d '[:space:]' <"$procs" 2>/dev/null || true) ]] && break
          sleep 0.25
        done
      fi
    fi
  fi
  if "$purge" && ! "$dry_run" && [[ -n $purge_data_root && -d $purge_data_root ]]; then
    local mount_rc=0
    mounts_at_or_under_status "$purge_data_root" || mount_rc=$?
    if ((mount_rc == 1)); then
      die "Mount(s) remain at or under $purge_data_root after stopping the Engine; unmount them or reboot, then rerun."
    elif ((mount_rc != 0)); then
      die "Cannot verify mounts at or under $purge_data_root (findmnt failed); refusing to delete it."
    fi
  fi
  say 'Remove the unit, slices, configuration and bridge'
  remove_file "$unit_file"
  remove_file "$slice_file"
  # The serving roles left the kernel and data slices when rollback-compose's 'docker compose up -d'
  # recreated them; anything still inside loses only its weight.
  local entry
  for entry in $weight_slices; do remove_file "/etc/systemd/system/${entry%%:*}"; done
  remove_file "$legacy_slice_file"
  remove_file "$daemon_config"
  remove_file "$runtime_env"
  if [[ -f $sysctl_file ]] && grep -q 'docker/isolation-host/setup.sh' "$sysctl_file"; then
    remove_file "$sysctl_file"
    printf '  user.max_user_namespaces keeps its value until the next boot\n'
  fi
  if "$removed"; then run systemctl daemon-reload; fi
  cleanup_engine_runtime_dir
  stop_empty_slices
  if [[ -d /sys/class/net/$bridge ]]; then run ip link delete "$bridge"; fi
  if "$purge"; then
    say 'Purge the data root, the remap account and the socket group'
    if [[ -n $purge_data_root && -d $purge_data_root ]]; then
      if ! "$dry_run"; then
        local recheck_real recheck_rc=0
        recheck_real=$(realpath -e -- "$purge_data_root" 2>/dev/null) ||
          die "Cannot re-verify $purge_data_root with realpath; refusing to delete it."
        [[ $recheck_real == "$purge_data_root" ]] ||
          die "$purge_data_root changed to non-canonical path ($recheck_real); refusing to delete it."
        mounts_at_or_under_status "$purge_data_root" || recheck_rc=$?
        if ((recheck_rc == 1)); then
          die "Mount(s) remain at or under $purge_data_root; refusing to delete it."
        elif ((recheck_rc != 0)); then
          die "Cannot verify mounts at or under $purge_data_root (findmnt failed); refusing to delete it."
        fi
      fi
      run rm -rf --one-file-system -- "$purge_data_root"
    fi
    # The host containerd keeps the Engine's namespaces with image leases and blobs.
    if has ctr; then
      local namespace items
      local ctr_cmd=(ctr --address /run/containerd/containerd.sock)
      for namespace in capyiso capyiso-plugins; do
        [[ $'\n'$("${ctr_cmd[@]}" namespaces list -q 2>/dev/null || true)$'\n' == *$'\n'"$namespace"$'\n'* ]] || continue
        items=$("${ctr_cmd[@]}" -n "$namespace" leases list -q 2>/dev/null || true)
        # shellcheck disable=SC2086 # one ID per word
        [[ -z $items ]] || run "${ctr_cmd[@]}" -n "$namespace" leases delete $items
        items=$("${ctr_cmd[@]}" -n "$namespace" content list -q 2>/dev/null || true)
        # shellcheck disable=SC2086 # one digest per word
        [[ -z $items ]] || run "${ctr_cmd[@]}" -n "$namespace" content rm $items
        run "${ctr_cmd[@]}" namespaces remove "$namespace" ||
          printf '  containerd namespace %s is not empty; inspect it with ctr -n %s\n' "$namespace" "$namespace"
      done
    fi
    if id "$remap_user" >/dev/null 2>&1; then run userdel "$remap_user"; fi
    # userdel usually removes the subordinate IDs; remove what remains.
    local file
    for file in /etc/subuid /etc/subgid; do
      if [[ -r $file ]] && grep -q "^$remap_user:" "$file"; then run sed -i "/^$remap_user:/d" "$file"; fi
    done
    if [[ -n $(group_gid "$engine_group") ]]; then run groupdel "$engine_group"; fi
    forget_host_env
  else
    printf '  kept %s, %s and group %s (use --purge to remove them)\n' "$data_root" "$remap_user" "$engine_group"
  fi
  finish_changes
}

cmd_rollback_state() {
  require_root
  take_lock
  ! guard_running || die 'The guard still runs: run rollback-compose first.'
  ! engine_active || die 'The dedicated Engine still runs: run rollback-engine first.'
  local users
  users=$(state_users)
  [[ -z $users ]] || die "Containers still bind $state_mount: $users. Recreate them without the overlays first (rollback-compose, then docker compose up -d)."
  local unit
  unit=$(state_mount_unit)
  say "Unmount $state_mount"
  if systemctl is-enabled --quiet "$unit" 2>/dev/null || mountpoint -q "$state_mount" 2>/dev/null; then
    run systemctl disable --now "$unit"
  fi
  remove_file "/etc/systemd/system/$unit"
  if "$removed"; then run systemctl daemon-reload; fi
  if "$purge"; then
    remove_file "$state_image"
    [[ ! -d $state_mount ]] || run rmdir "$state_mount"
    forget_host_env
    [[ ! -d $lib_dir ]] || printf '  %s keeps inventories; remove it by hand when done\n' "$lib_dir"
  else
    printf '  kept %s (use --purge to delete it)\n' "$state_image"
  fi
  finish_changes
}

cmd_rollback_cgroup() {
  require_root
  read_os
  take_lock
  is_rhel8 || precondition 'rollback-cgroup uses grubby on the RHEL 8 family'
  has grubby || precondition 'grubby not found'
  ! systemctl is-enabled --quiet "$engine_service" 2>/dev/null || die 'The dedicated Engine is still enabled: run rollback-engine first.'
  local entries=''
  if has grubby; then entries=$(grubby --info=ALL 2>/dev/null | sed -n 's/^args=//p' || true); fi
  if grep -qF "$cgroup_arg" <<<"$entries" || ! has grubby; then
    run grubby --update-kernel=ALL --remove-args="$cgroup_arg"
  else
    printf '  no boot entry has %s\n' "$cgroup_arg"
  fi
  grub_cmdline remove
  inventory_dir=$lib_dir/inventory/pre-cgroup-v1-$(date +%Y%m%d-%H%M%S)
  if "$dry_run"; then printf '  would save the inventory to %s\n' "$inventory_dir"; else cmd_inventory; fi
  printf '\nReboot in a planned window to return to cgroup v1, then run compare.\n'
  finish_changes
}

# ---------------------------------------------------------------------------------------------
# The load harness's own Engine (packages/testing/src/isolation-load/README.md, "On a deployment
# host"). A formal load run uses the production slice layout: load-engine gives the harness Engine
# what engine gives the dedicated one, and nothing else of the production setup.

load_dropin_dir() { printf '/etc/systemd/system/%s.d' "$load_unit"; }
load_dropin() { printf '%s/capybara-slice.conf' "$(load_dropin_dir)"; }
# The original config and slice files, kept for an exact rollback; root-only like what it copies.
load_state_root=/var/lib/capybara-load-engine
load_state() { printf '%s/%s' "$load_state_root" "$load_unit"; }
data_state() { printf '%s/%s' "$load_state_root" "$data_unit"; }
docker_at() { # socket args...
  local socket=$1; shift
  env -i HOME="${HOME:-/root}" PATH="$PATH" docker --host "unix://$socket" "$@"
}
docker_load() { docker_at "$load_socket" "$@"; }
unit_active() { systemctl is-active --quiet "$1" 2>/dev/null; }
load_unit_active() { unit_active "$load_unit"; }
load_unit_cgroup() { systemctl show -p ControlGroup --value "$load_unit" 2>/dev/null || true; }
load_unit_in_kernel_slice() { [[ $(load_unit_cgroup) == "/$(slice_cgroup "$kernel_slice")/"* ]]; }
same_path() { [[ $(realpath -m -- "$1") == "$2" ]]; }
# Whether a running unit started before its config last changed (a run stopped before the restart).
# Same-second mtime is treated as already applied because normal runs restart right after writing
# the config and a spurious restart would stop running sandboxes.
config_newer_than_unit() { # config unit
  local started
  started=$(systemctl show -p ActiveEnterTimestamp --value "$2" 2>/dev/null || true)
  [[ -n $started ]] && started=$(date -d "$started" +%s 2>/dev/null) || return 1
  (($(stat -c %Y "$1") > started))
}

# The drop-in records the Engine's cgroup-parent before load-engine (or none) for the rollback.
render_load_dropin() { # previous cgroup-parent
  cat <<DROPIN
# Managed by docker/isolation-host/setup.sh load-engine (README.md, CPU weights): the load
# harness's Engine carries the lanes' create, start and attach traffic and weighs with the kernel,
# as the dedicated Engine does. rollback-load-engine restores $load_config
# (from $(load_state) or the next line) and removes this file.
# cgroup-parent before load-engine: $1
[Service]
Slice=$kernel_slice
DROPIN
}

# The previous cgroup-parent the drop-in records, or nothing without a drop-in.
load_previous_parent() {
  local dropin previous
  dropin=$(load_dropin)
  [[ -f $dropin ]] || return 0
  previous=$(sed -n 's/^# cgroup-parent before load-engine: //p' "$dropin" | tail -n 1)
  [[ $previous =~ ^[A-Za-z0-9@._:/-]+$ ]] ||
    die "$dropin records no previous cgroup-parent; restore $load_config by hand and remove the file."
  printf '%s' "$previous"
}

# A config's cgroup-parent (empty when unset), after checking that the file is a JSON object.
config_parent() { # config
  local parent
  [[ ! -L $1 ]] || die "Refusing a symlink at $1."
  jq -e 'type == "object"' "$1" >/dev/null 2>&1 || die "$1 is not a JSON object."
  parent=$(jq -r '."cgroup-parent" // ""' "$1")
  [[ $parent =~ ^[A-Za-z0-9@._:/-]*$ ]] || die "$1 has an unexpected cgroup-parent; fix it by hand."
  printf '%s' "$parent"
}
load_config_parent() { config_parent "$load_config"; }

# A slice name as cgroup-parent is a slice only with the systemd cgroup driver.
require_systemd_driver() { # config parent
  local driver
  driver=$(jq -r '(."exec-opts" // [])[]? | strings | select(startswith("native.cgroupdriver=")) | sub("native.cgroupdriver="; "")' "$1")
  [[ -z $driver || $driver == systemd ]] ||
    die "$1 sets the $driver cgroup driver; cgroup-parent $2 needs native.cgroupdriver=systemd."
}

# Replace a config with CONTENT, keeping its mode and owner.
put_config() { # config content
  local mode owner
  mode=0$(stat -c '%a' "$1") owner=$(stat -c '%u:%g' "$1")
  put_file "$1" "$mode" "$2"
  if "$file_changed" && [[ $owner != 0:0 ]]; then run chown "$owner" "$1"; fi
}
put_load_config() { put_config "$load_config" "$1"; }

# Tie a dockerd's three options to each other and to the Engine that answers, so that no other name
# for the default or the dedicated Engine's unit, config or socket gets through: the unit's ExecStart
# must pass --config-file CONFIG, the socket must be one the config or ExecStart serves, and the
# Engine on the socket must be neither the default nor the dedicated Engine (compared by Engine ID).
# Sets harness_id to the answering Engine's ID (empty when it does not answer).
harness_id=''
check_harness_engine() { # unit config socket
  local unit=$1 config=$2 socket=$3
  local exec_start argv words token next arg config_named=false socket_named=false
  harness_id=''
  exec_start=$(systemctl show -p ExecStart --value "$unit" 2>/dev/null || true)
  # One "{ path=... ; argv[]=ARGS ; ... }" per command line, specifiers already expanded.
  while IFS= read -r argv; do
    read -ra words <<<"$argv"
    next=''
    for token in "${words[@]}"; do
      arg=''
      case "$next" in
        config) if same_path "$token" "$config"; then config_named=true; fi ;;
        host) arg=$token ;;
      esac
      next=''
      case "$token" in
        --config-file) next=config ;;
        --config-file=*) if same_path "${token#*=}" "$config"; then config_named=true; fi ;;
        -H|--host) next=host ;;
        -H=*|--host=*) arg=${token#*=} ;;
      esac
      if [[ $arg == unix://* ]] && same_path "${arg#unix://}" "$socket"; then socket_named=true; fi
    done
  done < <(grep -o 'argv\[\]=[^;]*' <<<"$exec_start" | sed 's/^argv\[\]=//')
  if [[ -z $exec_start ]]; then
    precondition "$unit has no ExecStart to check against $config and $socket"
  elif ! "$config_named"; then
    die "$unit does not start dockerd with --config-file $config (its ExecStart: $(grep -o 'argv\[\]=[^;]*' <<<"$exec_start" | head -n 1)); name that unit's own config."
  fi
  local id other answered=false
  if has docker && id=$(docker_at "$socket" info --format '{{.ID}}' 2>/dev/null) && [[ -n $id ]]; then
    answered=true harness_id=$id
    other=$(docker_default info --format '{{.ID}}' 2>/dev/null || true)
    [[ $id != "$other" ]] || die "$socket answers as the default Engine (ID $id); it is never changed."
    other=$(docker_isolated info --format '{{.ID}}' 2>/dev/null || true)
    [[ $id != "$other" ]] || die "$socket answers as the dedicated Engine (ID $id); use engine and rollback-engine for it."
  fi
  if [[ -f $config ]] && has jq; then
    local host
    while IFS= read -r host; do
      if [[ $host == unix://* ]] && same_path "${host#unix://}" "$socket"; then socket_named=true; fi
    done < <(jq -r '(.hosts // [])[]? | strings' "$config" 2>/dev/null || true)
  fi
  [[ -z $exec_start ]] || "$socket_named" ||
    die "Neither the hosts of $config nor the ExecStart of $unit serve $socket."
  has docker || precondition 'the docker CLI not found'
  if ! "$answered" && unit_active "$unit"; then
    precondition "$unit runs but $socket does not answer, so the Engine and its containers are unknown"
  fi
}
check_load_engine() { check_harness_engine "$load_unit" "$load_config" "$load_socket"; }

# Check the test dockerd like the Engine, and that it is not the Engine under another name.
check_data_engine() {
  local engine_id=''
  if unit_active "$load_unit"; then engine_id=$(docker_load info --format '{{.ID}}' 2>/dev/null || true); fi
  check_harness_engine "$data_unit" "$data_config" "$data_socket"
  [[ -z $harness_id || $harness_id != "$engine_id" ]] ||
    die "$data_socket answers as the harness Engine on $load_socket (ID $harness_id): --data-engine-* name the test dockerd."
}

# A restart stops every container of a dockerd: refuse while it runs any (a precondition).
require_idle() { # unit socket why
  local running
  if ! running=$(docker_at "$2" ps -q 2>/dev/null); then
    precondition "$1 must restart ($3), but $2 does not answer, so its containers are unknown"
  elif [[ -n $running ]]; then
    precondition "$1 must restart ($3), but it runs $(grep -c . <<<"$running") container(s); a restart stops them. Wait for the run to end or remove them (docker --host unix://$2 rm -f ...), then rerun"
  fi
}
require_load_engine_idle() { require_idle "$load_unit" "$load_socket" "$1"; }

# Wait for a restarted dockerd to answer.
wait_for_dockerd() { # unit socket
  local i
  for ((i = 0; i < 60; i++)); do docker_at "$2" info >/dev/null 2>&1 && break; sleep 1; done
  docker_at "$2" info >/dev/null 2>&1 || die "$1 did not answer on $2 after the restart. Check journalctl -u $1."
}

cmd_load_engine() {
  require_root
  take_lock
  [[ -d /run/systemd/system ]] || precondition 'the host is not booted with systemd'
  if ! is_cgroup2; then precondition 'the host runs cgroup v1; the CPU weights need cgroup v2'
  elif ! has_controllers; then precondition "cgroup v2 lacks cpu, memory or pids: $(cgroup_controllers)"; fi
  has jq || precondition 'jq not found: install it (apt-get install jq or dnf install jq)'
  if [[ -f $unit_file && -n $cli_slice_caps ]]; then
    die "The dedicated Engine is installed and its layout in $host_env sets the lanes slice's caps: drop --slice-*, or change them with engine."
  fi
  local load_state
  load_state=$(systemctl show -p LoadState --value "$load_unit" 2>/dev/null || true)
  if [[ $load_state == loaded ]]; then check_load_engine
  else precondition "$load_unit is not loaded (LoadState=${load_state:-unknown}): install the harness Engine's unit first"; fi
  local current='' have_config=false
  if [[ ! -f $load_config ]]; then precondition "$load_config does not exist"
  elif has jq; then
    current=$(load_config_parent)
    have_config=true
    require_systemd_driver "$load_config" "$slice"
  fi
  # The test dockerd (optional): only its config's cgroup-parent; its unit stays where it is, as the
  # deployment's dockerd stays in system.slice and only its containers move.
  local data_current='' data_have=false data_changes=false data_new='' data_restart=false
  if [[ -n $data_unit ]]; then
    load_state=$(systemctl show -p LoadState --value "$data_unit" 2>/dev/null || true)
    if [[ $load_state == loaded ]]; then check_data_engine
    else precondition "$data_unit is not loaded (LoadState=${load_state:-unknown}): install the test dockerd's unit first"; fi
    if [[ ! -f $data_config ]]; then precondition "$data_config does not exist"
    elif has jq; then
      data_current=$(config_parent "$data_config")
      data_have=true
      require_systemd_driver "$data_config" "$data_slice"
    fi
  fi

  # Decide everything before the first write, so a refusal leaves the host as it was.
  local dropin state previous dropin_content new_config='' config_changes=false dropin_changes=false restart=false
  dropin=$(load_dropin)
  state=$(load_state)
  previous=$(load_previous_parent)
  previous=${previous:-${current:-none}}
  dropin_content=$(render_load_dropin "$previous")
  [[ -f $dropin && $(<"$dropin") == "$dropin_content" ]] || dropin_changes=true
  if "$have_config" && [[ $current != "$slice" ]]; then
    config_changes=true
    new_config=$(jq --arg parent "$slice" '."cgroup-parent" = $parent' "$load_config")
  fi
  # Also after a run interrupted between writing the drop-in and restarting.
  if load_unit_active && { "$dropin_changes" || "$config_changes" || ! load_unit_in_kernel_slice; }; then
    restart=true
    require_load_engine_idle "to run in $kernel_slice with cgroup-parent $slice"
  fi
  if "$data_have" && [[ $data_current != "$data_slice" ]]; then
    data_changes=true
    data_new=$(jq --arg parent "$data_slice" '."cgroup-parent" = $parent' "$data_config")
  fi
  # dockerd reads cgroup-parent only at start: also after a run interrupted before the restart.
  if [[ -n $data_unit ]] && unit_active "$data_unit" &&
    { "$data_changes" || { "$data_have" && config_newer_than_unit "$data_config" "$data_unit"; }; }; then
    data_restart=true
    require_idle "$data_unit" "$data_socket" "to start its containers with cgroup-parent $data_slice"
  fi

  # Keep what this replaces, once, in root-only directories: the slice files there before the
  # first run (hand-written ones, or the dedicated Engine's; $state/slices records that the first
  # run looked) and each config's exact bytes, mode and owner.
  local unit data_state
  ensure_dir "$load_state_root" 0700 0 0
  ensure_dir "$state" 0700 0 0
  if [[ ! -d $state/slices ]]; then
    run install -d -m 0700 "$state/slices"
    for unit in "$top_slice" "$kernel_slice" "$data_slice" "$slice"; do
      if [[ -f /etc/systemd/system/$unit ]]; then run cp -p -- "/etc/systemd/system/$unit" "$state/slices/$unit"; fi
    done
  fi
  if "$config_changes" && [[ ! -e $state/config.json ]]; then
    run cp -p -- "$load_config" "$state/config.json"
    put_file "$state/config.path" 0600 "$load_config"
  fi
  if [[ -n $data_unit ]]; then
    data_state=$(data_state)
    if "$data_changes" || [[ -d $data_state ]]; then ensure_dir "$data_state" 0700 0 0; fi
    if "$data_changes" && [[ ! -e $data_state/config.json ]]; then
      run cp -p -- "$data_config" "$data_state/config.json"
      put_file "$data_state/config.path" 0600 "$data_config"
      # A rollback of this Engine without the --data-engine-* options then refuses.
      put_file "$data_state/harness-engine" 0600 "$load_unit"
    fi
  fi

  say 'CPU-weighted slices'
  write_slices
  say "The harness Engine $load_unit"
  ensure_parent "$(load_dropin_dir)"
  put_file "$dropin" 0644 "$dropin_content"
  if "$config_changes"; then put_load_config "$new_config"
  elif ! "$have_config"; then printf '  would set "cgroup-parent": "%s" in %s\n' "$slice" "$load_config"; fi
  if [[ -n $data_unit ]]; then
    say "The test dockerd $data_unit"
    if "$data_changes"; then put_config "$data_config" "$data_new"
    elif ! "$data_have"; then printf '  would set "cgroup-parent": "%s" in %s\n' "$data_slice" "$data_config"; fi
  fi
  if "$slices_changed" || "$dropin_changes"; then run systemctl daemon-reload; fi
  apply_slices
  if "$restart"; then
    printf '  restarting %s: it moves into %s and its new containers into %s\n' "$load_unit" "$kernel_slice" "$slice"
    run systemctl restart "$load_unit"
  elif ! load_unit_active; then
    printf '  %s is not running; it starts in %s with cgroup-parent %s\n' "$load_unit" "$kernel_slice" "$slice"
  fi
  if "$data_restart"; then
    printf '  restarting %s: its new containers go into %s\n' "$data_unit" "$data_slice"
    run systemctl restart "$data_unit"
  elif [[ -n $data_unit ]] && ! unit_active "$data_unit"; then
    printf '  %s is not running; it starts with cgroup-parent %s\n' "$data_unit" "$data_slice"
  fi
  if "$dry_run"; then finish_changes; return; fi

  say 'Verify'
  if "$restart"; then wait_for_dockerd "$load_unit" "$load_socket"; fi
  if "$data_restart"; then wait_for_dockerd "$data_unit" "$data_socket"; fi
  blocks=0
  check_slice_weights
  ((blocks == 0)) || die 'The slice CPU weights did not apply. Check systemctl status on the slices above.'
  [[ $(load_config_parent) == "$slice" ]] || die "$load_config lost its cgroup-parent."
  ok "$load_config: cgroup-parent $slice"
  if load_unit_active; then
    load_unit_in_kernel_slice || die "$load_unit runs in $(load_unit_cgroup), not in $kernel_slice."
    ok "$load_unit runs in $(load_unit_cgroup)"
  fi
  if [[ -n $data_unit ]]; then
    [[ $(config_parent "$data_config") == "$data_slice" ]] || die "$data_config lost its cgroup-parent."
    ok "$data_config: cgroup-parent $data_slice"
  fi
  if ((changes == 0)); then
    printf '\nNothing changed: the slices, %s%s and %s already match.\n' "$load_config" "${data_unit:+, $data_config}" "$dropin"
  else
    printf '\nDone: %d change(s). Start the harness in %s (systemd-run --slice=%s).\n' "$changes" "$kernel_slice" "$kernel_slice"
  fi
}

# The test dockerd's part of rollback-load-engine, decided before any write. Sets data_restore
# (exact, parent or empty), data_new, data_exact (the kept copy is done with) and data_restart.
data_restore='' data_new='' data_exact=false data_restart=false
decide_data_rollback() {
  local data_state current previous dir
  data_restore='' data_new='' data_exact=false data_restart=false
  if [[ -z $data_unit ]]; then
    # Without the options, refuse while this Engine's test dockerd still has a change to undo.
    for dir in "$load_state_root"/*/; do
      [[ -f ${dir}harness-engine && $(<"${dir}harness-engine") == "$load_unit" ]] || continue
      die "load-engine changed the test dockerd $(basename "$dir") of $load_unit: pass its --data-engine-unit, --data-engine-config and --data-engine-socket too."
    done
    return 0
  fi
  data_state=$(data_state)
  [[ -d $data_state ]] || return 0
  has jq || precondition 'jq not found: install it (apt-get install jq or dnf install jq)'
  if [[ -r $data_state/config.path ]]; then
    [[ $(<"$data_state/config.path") == "$data_config" ]] ||
      die "load-engine changed $(<"$data_state/config.path") for $data_unit, not $data_config."
  fi
  if systemctl cat "$data_unit" >/dev/null 2>&1; then check_data_engine; fi
  [[ -f $data_state/config.json && -f $data_config ]] && has jq || return 0
  current=$(config_parent "$data_config")
  # The kept original comes back byte for byte unless the file changed since load-engine.
  if [[ $(jq -S . "$data_config") == "$(jq -S --arg parent "$data_slice" '."cgroup-parent" = $parent' "$data_state/config.json")" ]]; then
    data_exact=true
    cmp -s -- "$data_config" "$data_state/config.json" || data_restore=exact
  else
    previous=$(jq -r '."cgroup-parent" // "none"' "$data_state/config.json")
    printf '  %s changed since load-engine: only its cgroup-parent is restored (original in %s)\n' "$data_config" "$data_state/config.json"
    if [[ $previous == none && -n $current ]]; then
      data_restore=parent data_new=$(jq 'del(."cgroup-parent")' "$data_config")
    elif [[ $previous != none && $current != "$previous" ]]; then
      data_restore=parent data_new=$(jq --arg parent "$previous" '."cgroup-parent" = $parent' "$data_config")
    fi
  fi
  if [[ -n $data_restore ]] && unit_active "$data_unit"; then
    data_restart=true
    require_idle "$data_unit" "$data_socket" "to start its containers outside $data_slice"
  fi
}

cmd_rollback_load_engine() {
  require_root
  take_lock
  # The scale agent's unit runs in capybara-kernel.slice: remove it first.
  [[ ! -f /etc/systemd/system/capybara-scale-agent.socket ]] ||
    precondition "the scale agent is installed and runs in $kernel_slice: run rollback-scale-agent first"
  local dropin state previous current new_config='' config_changes=false restart=false exact=false tied=false
  dropin=$(load_dropin)
  state=$(load_state)
  if [[ -f $dropin || -d $state ]]; then
    has jq || precondition 'jq not found: install it (apt-get install jq or dnf install jq)'
    if [[ -r $state/config.path ]]; then
      [[ $(<"$state/config.path") == "$load_config" ]] ||
        die "load-engine changed $(<"$state/config.path") for $load_unit, not $load_config."
      tied=true
    fi
    if systemctl cat "$load_unit" >/dev/null 2>&1; then check_load_engine; tied=true; fi
  fi
  previous=$(load_previous_parent)
  if [[ -n $previous ]] && ! "$tied"; then
    printf '  %s is gone and load-engine recorded no config change: %s is left as it is\n' "$load_unit" "$load_config"
  elif [[ -f $load_config ]] && has jq && [[ -n $previous || -f $state/config.json ]]; then
    current=$(load_config_parent)
    if [[ -f $state/config.json ]]; then
      # The kept original comes back byte for byte unless the file changed since load-engine.
      if [[ $(jq -S . "$load_config") == "$(jq -S --arg parent "$slice" '."cgroup-parent" = $parent' "$state/config.json")" ]]; then
        exact=true
        cmp -s -- "$load_config" "$state/config.json" || config_changes=true
      else
        previous=${previous:-$(jq -r '."cgroup-parent" // "none"' "$state/config.json")}
        printf '  %s changed since load-engine: only its cgroup-parent is restored (original in %s)\n' "$load_config" "$state/config.json"
      fi
    fi
    if ! "$exact" && [[ $previous == none && -n $current ]]; then
      config_changes=true
      new_config=$(jq 'del(."cgroup-parent")' "$load_config")
    elif ! "$exact" && [[ -n $previous && $previous != none && $current != "$previous" ]]; then
      config_changes=true
      new_config=$(jq --arg parent "$previous" '."cgroup-parent" = $parent' "$load_config")
    fi
  fi
  if load_unit_active && { [[ -f $dropin ]] || "$config_changes"; }; then
    restart=true
    require_load_engine_idle 'to leave the Capybara slices'
  fi
  decide_data_rollback

  say "Restore the harness Engine $load_unit"
  if [[ -z $previous && ! -d $state ]]; then printf '  no %s: nothing of %s to restore\n' "$dropin" "$load_unit"; fi
  if "$config_changes" && "$exact"; then
    run cp -p -- "$state/config.json" "$load_config"
  elif "$config_changes"; then
    put_load_config "$new_config"
  fi
  if "$exact"; then remove_file "$state/config.json"; remove_file "$state/config.path"; fi
  remove_file "$dropin"
  if [[ -d $(load_dropin_dir) && -z $(ls -A "$(load_dropin_dir)") ]]; then run rmdir "$(load_dropin_dir)"; fi

  local data_state=''
  if [[ -n $data_unit ]]; then
    data_state=$(data_state)
    say "Restore the test dockerd $data_unit"
    if [[ ! -d $data_state ]]; then
      printf '  load-engine changed nothing of %s: %s is left as it is\n' "$data_unit" "$data_config"
    fi
    case "$data_restore" in
      exact) run cp -p -- "$data_state/config.json" "$data_config" ;;
      parent) put_config "$data_config" "$data_new" ;;
    esac
    # The copy stays only when the file changed since load-engine (as for the Engine's).
    if "$data_exact"; then
      remove_file "$data_state/config.json"; remove_file "$data_state/config.path"; remove_file "$data_state/harness-engine"
    fi
  fi

  say 'Restore the slices'
  local unit file removed_slices=() kept_slices=()
  for unit in "$slice" "$kernel_slice" "$data_slice" "$top_slice"; do
    file=/etc/systemd/system/$unit
    if [[ -f $state/slices/$unit ]]; then
      # It was there before load-engine: put the original back and keep the slice running.
      cmp -s -- "$file" "$state/slices/$unit" || run cp -p -- "$state/slices/$unit" "$file"
      remove_file "$state/slices/$unit"
      kept_slices+=("$unit")
    elif [[ -f $unit_file ]]; then
      kept_slices+=("$unit")
    elif [[ -f $file ]] && grep -qF 'Managed by docker/isolation-host/setup.sh' "$file"; then
      remove_file "$file"
      removed_slices+=("$unit")
    fi
  done
  for unit in "${kept_slices[@]}"; do
    # Drop the runtime weights and caps load-engine applied; the restored file's values take over.
    if [[ ! -f $unit_file ]]; then
      for file in CPUWeight MemoryMax CPUQuota TasksMax; do
        remove_file "/run/systemd/system.control/$unit.d/50-$file.conf"
      done
    fi
    printf '  kept %s (it was there before load-engine)\n' "$unit"
  done
  for file in "$state/slices" "$state" ${data_state:+"$data_state"} "$load_state_root"; do
    if [[ -d $file && -z $(ls -A "$file") ]]; then run rmdir "$file"; fi
  done
  if "$removed"; then run systemctl daemon-reload; fi
  if "$restart"; then run systemctl restart "$load_unit"; fi
  if "$data_restart"; then run systemctl restart "$data_unit"; fi
  # After the restart the Engine has left capybara-kernel.slice. A kept slice still nests in
  # capybara.slice: stopping that would stop the kept one, so it only loses its runtime weight.
  if ((${#kept_slices[@]})) && [[ ${removed_slices[*]} == *"$top_slice"* ]]; then
    removed_slices=("${removed_slices[@]/$top_slice/}")
    if systemctl is-active --quiet "$top_slice" 2>/dev/null; then run systemctl revert "$top_slice" || true; fi
  fi
  local stop=() unit_name
  for unit_name in "${removed_slices[@]}"; do [[ -z $unit_name ]] || stop+=("$unit_name"); done
  if ((${#stop[@]})); then stop_empty_slices "${stop[@]}"; fi
  finish_changes
  if ! "$dry_run" && ((changes == 0)); then printf '\nNothing changed: no load-engine changes remain.\n'; fi
}

# ---------------------------------------------------------------------------------------------
# The isolation-load scale agent (4.3b, docs/deploy/isolation-capacity.md). A reference-host run
# refuses to start outside capybara-kernel.slice, and an agent that sshd starts runs in the load
# account's session. So the agent is a socket-activated service: the controller key's forced
# command relays the SSH session to a socket only the load account can open, and each connection
# starts one instance in the kernel slice as that account (stdin and stdout are the connection).
# The account starts the agent by connecting and stops it by closing the connection; it gets no
# sudo or polkit grant, so it cannot start, stop or change any unit.

agent_socket_unit=capybara-scale-agent.socket
agent_service_unit=capybara-scale-agent@.service
agent_socket_path=/run/capybara-scale-agent.sock
agent_config_dir=/etc/capybara-scale-agent
agent_env_file=$agent_config_dir/agent.env
agent_wrapper=/usr/local/libexec/capybara-scale-agent
agent_libexec_marker=$agent_config_dir/libexec-created
agent_tmp_root=/run/capybara-scale-agent
agent_entry=packages/testing/src/isolation-load/scale-entry.ts

render_agent_socket() { # group
  cat <<UNIT
# Managed by docker/isolation-host/setup.sh scale-agent (#1519). One connection at a time, and only
# from $agent_user: each starts one $agent_service_unit instance.
[Unit]
Description=Capybara isolation-load scale agent socket
Documentation=https://github.com/capybara-hq/core/blob/main/docs/deploy/isolation-capacity.md

[Socket]
ListenStream=$agent_socket_path
SocketUser=$agent_user
SocketGroup=$1
SocketMode=0600
Accept=yes
MaxConnections=1
RemoveOnStop=yes
UNIT
}

render_agent_service() { # group, guard state directory
  cat <<UNIT
# Managed by docker/isolation-host/setup.sh scale-agent (#1519). The agent reads its bootstrap from
# the connection and the whole run uses it; stderr goes to the journal. When it exits, systemd stops
# what it left in the unit's cgroup, then removes its private /tmp and its TMPDIR (a runtime
# directory: removed once the unit's mount namespace is gone, and with /run on reboot). The file system is
# read-only except the guard's state directory and TMPDIR. Both hold bind sources (the sandboxes',
# the harness HAProxy's config) that the test Engines must see in the host's mount namespace, so
# neither is below the private /tmp. The agent reaches the test dockerd and the harness Engine through
# their sockets (DOCKER_HOST, CAPYBARA_ISOLATION_LOAD_ENGINE_SOCKET), as members of their group.
[Unit]
Description=Capybara isolation-load scale agent
Documentation=https://github.com/capybara-hq/core/blob/main/docs/deploy/isolation-capacity.md
CollectMode=inactive-or-failed

[Service]
Type=simple
User=$agent_user
Group=$1
Slice=$kernel_slice
WorkingDirectory=$agent_checkout
Environment=PATH=$agent_node:/usr/local/bin:/usr/bin:/bin
EnvironmentFile=$agent_env_file
ExecStart=$agent_checkout/node_modules/.bin/tsx --tsconfig tsconfig.base.json --conditions=@capybara-hq/source $agent_entry
StandardInput=socket
StandardOutput=socket
StandardError=journal
NoNewPrivileges=yes
ProtectSystem=strict
PrivateTmp=yes
ReadWritePaths=$2
RuntimeDirectory=capybara-scale-agent/%i
RuntimeDirectoryMode=0700
Environment=TMPDIR=/run/capybara-scale-agent/%i
KillMode=control-group
TimeoutStopSec=120
UNIT
}

# The forced command of the controller's key. Node is the relay: no socat or netcat needed.
render_agent_wrapper() {
  cat <<WRAPPER
#!/bin/sh
# Managed by docker/isolation-host/setup.sh scale-agent (#1519): the forced command of the scale
# controller's SSH key. Relays this session to $agent_socket_path; the connection starts the
# agent in $kernel_slice, and the end of the session stops it. No variable of the session reaches
# Node (env -i).
exec /usr/bin/env -i PATH=$agent_node:/usr/bin:/bin $agent_node/node -e 'const s = require("net").connect(process.argv[1]); s.on("error", () => process.exit(1)); s.on("close", () => process.exit(0)); process.stdin.pipe(s); s.pipe(process.stdout);' $agent_socket_path
WRAPPER
}

# The agent's environment: KEY=VALUE lines without quoting, comments dropped. Never sourced here.
render_agent_env() {
  local line key
  printf '# Managed by docker/isolation-host/setup.sh scale-agent from %s.\n' "$agent_env"
  while IFS= read -r line || [[ -n $line ]]; do
    [[ -z ${line//[[:space:]]/} || $line == \#* ]] && continue
    [[ $line =~ ^([A-Za-z_][A-Za-z0-9_]*)=[A-Za-z0-9@%+=:,./_-]*$ ]] ||
      die "$agent_env: '${line%%=*}=…' is not KEY=VALUE with a plain value (letters, digits and @%+=:,./_-)."
    key=${BASH_REMATCH[1]}
    case "$key" in
      PATH|HOME|USER|LOGNAME|SHELL|TMPDIR|LD_*) die "$agent_env sets $key; the unit sets it." ;;
      NODE_OPTIONS|NODE_PATH|BASH_ENV|ENV) die "$agent_env sets $key, which changes what the agent runs." ;;
      # Only a run's replica processes trust its CA, through their own environment.
      NODE_EXTRA_CA_CERTS) die "$agent_env sets $key: only a run's replica processes trust its CA." ;;
    esac
    printf '%s\n' "$line"
  done <"$agent_env"
}

# The running agent instances. Fails when systemd cannot tell: never read that as idle.
agent_instances() {
  [[ -d /run/systemd/system ]] || return 0
  local out
  out=$(systemctl list-units --plain --no-legend --state=active,activating,deactivating,reloading \
    'capybara-scale-agent@*.service') || return 1
  awk '{ print $1 }' <<<"$out"
}
# Succeeds when no instance runs. Otherwise sets agent_busy_reason and fails: an instance runs or
# systemd cannot tell. The caller decides what to undo before refusing.
agent_busy_reason=''
agent_idle() {
  local running
  if ! running=$(agent_instances); then
    agent_busy_reason='systemctl cannot list the scale agent instances, so whether one runs is unknown'
    return 1
  elif [[ -n $running ]]; then
    agent_busy_reason="a scale agent runs ($(tr '\n' ' ' <<<"$running")); wait for the run to end or stop it with systemctl stop 'capybara-scale-agent@*'"
    return 1
  fi
  return 0
}

# systemd removes each instance's TMPDIR (RuntimeDirectory) when the instance stops, and /run is
# empty after a reboot; a removal that failed leaves a stale directory. Called once no instance
# ran; a directory whose instance (same %i) is still active is kept, and a later connection gets a
# new instance name, never one of these.
clean_agent_tmp() {
  local dir
  for dir in "$agent_tmp_root"/*; do
    [[ -d $dir && ! -L $dir ]] || continue
    systemctl is-active --quiet "capybara-scale-agent@${dir##*/}.service" 2>/dev/null && continue
    run rm -rf --one-file-system -- "$dir"
  done
}

# M1: the load account's effective sshd settings (docs/deploy/isolation-capacity.md, step 3). The
# controller key's options narrow a session further, but these hold for any key of the account.
agent_sshd_expected='allowtcpforwarding no
allowstreamlocalforwarding no
permittunnel no
permittty no
allowagentforwarding no
x11forwarding no
permituserrc no
permituserenvironment no
authenticationmethods publickey'
# check_sshd ACCOUNT: the load account forwards nothing; the secondaries reach host 1's services
# directly, never through a tunnel.
check_sshd() {
  local account=$1 effective line key file files expected
  if ! has sshd; then precondition 'sshd not found: the controller reaches the agent over SSH'; return 0; fi
  if ! id "$account" >/dev/null 2>&1; then precondition "the account $account does not exist"; return 0; fi
  if ! effective=$(sshd -T -C "user=$account,host=scale-controller,addr=127.0.0.1" 2>&1); then
    precondition "sshd -T failed for $account: $(head -n 1 <<<"$effective")"
    return 0
  fi
  expected=$agent_sshd_expected
  while IFS= read -r line; do
    key=${line%% *}
    grep -qxF "$line" <<<"$effective" ||
      precondition "sshd gives $account '$(grep -m 1 "^$key " <<<"$effective" || printf 'no %s' "$key")', expected '$line': add a Match User $account block (README.md, The scale agent unit)"
  done <<<"$expected"
  # Keys in root-owned files only: never in the account's home, which it could rewrite.
  read -ra files <<<"$(sed -n 's/^authorizedkeysfile //p' <<<"$effective")"
  for file in "${files[@]}"; do
    if [[ $file != /* || $file == *%h* || $file == *%U* || $file == *%i* ]]; then
      precondition "sshd reads $account's keys from $file: use a root-owned AuthorizedKeysFile such as /etc/ssh/capybara-scale/%u.keys"
      continue
    fi
    file=${file//%u/$account}
    file=${file//%%/%}
    if [[ -e $file || -L $file ]] &&
      ! [[ ! -L $file && $(stat -c '%u' "$file") == 0 && $(stat -c '%u' "$(dirname "$file")") == 0 &&
        $(( 8#$(stat -c '%a' "$file") & 8#022 )) == 0 ]]; then
      precondition "$file must be a root-owned regular file, not group or other writable, in a root-owned directory"
    fi
  done
  return 0
}

cmd_scale_agent() {
  require_root
  take_lock
  [[ -d /run/systemd/system ]] || precondition 'the host is not booted with systemd'
  is_cgroup2 || precondition 'the host runs cgroup v1; the CPU weights need cgroup v2'
  [[ -n $agent_env ]] || die 'scale-agent needs --agent-env: the test Engine settings the agent runs with.'
  [[ -f $agent_env && ! -L $agent_env ]] || die "$agent_env is not a regular file."
  local group='' groups
  if ! id "$agent_user" >/dev/null 2>&1; then
    precondition "the account $agent_user does not exist: create the load account first"
  else
    [[ $(id -u "$agent_user") != 0 ]] || die "$agent_user has uid 0."
    group=$(id -gn "$agent_user")
    groups=" $(id -Gn "$agent_user") "
    for name in docker sudo wheel admin; do
      [[ $groups != *" $name "* ]] || die "$agent_user is in the $name group; the load account must not be."
    done
  fi
  [[ -x $agent_node/node ]] || precondition "$agent_node/node is not an executable"
  [[ -f $agent_checkout/$agent_entry ]] || precondition "$agent_checkout has no $agent_entry"
  [[ -x $agent_checkout/node_modules/.bin/tsx ]] || precondition "$agent_checkout has no node_modules/.bin/tsx: install its dependencies"
  if ! { [[ -f /etc/systemd/system/$kernel_slice ]] &&
    grep -qF 'Managed by docker/isolation-host/setup.sh' "/etc/systemd/system/$kernel_slice"; }; then
    precondition "$kernel_slice is not installed: run load-engine (or engine) first"
  fi
  local env_content state
  env_content=$(render_agent_env)
  # The guard's state directory: the one writable path, outside the private /tmp.
  state=$(sed -n 's/^CAPYBARA_ISOLATION_LOAD_STATE_DIRECTORY=//p' <<<"$env_content" | tail -n 1)
  [[ $state =~ ^/[A-Za-z0-9._/-]+$ && $state != *..* ]] ||
    die "$agent_env must set CAPYBARA_ISOLATION_LOAD_STATE_DIRECTORY to a plain absolute path outside /tmp."
  local real tmp
  if real=$(realpath -e -- "$state" 2>/dev/null) && [[ -d $real ]]; then
    state=$real
  else
    precondition "the guard state directory $state does not exist"
  fi
  # Compared after resolving symlinks and doubled slashes: the unit's /tmp and /var/tmp are private.
  for tmp in /tmp /var/tmp; do
    [[ $state != "$tmp" && $state != "$tmp"/* ]] ||
      die "$agent_env must set CAPYBARA_ISOLATION_LOAD_STATE_DIRECTORY outside /tmp and /var/tmp (it resolves to $state)."
  done
  check_sshd "$agent_user"
  local idle=true
  agent_idle || { idle=false; precondition "$agent_busy_reason"; }

  say "The scale agent ($agent_socket_unit, $agent_service_unit)"
  if "$idle"; then clean_agent_tmp; fi
  ensure_dir "$agent_config_dir" 0755 0 0
  put_file "$agent_env_file" 0640 "$env_content"
  if [[ -n $group ]] && [[ $(stat -c '%U:%G' "$agent_env_file" 2>/dev/null || true) != "root:$group" ]]; then
    run chown "root:$group" "$agent_env_file"
  fi
  local libexec
  libexec=$(dirname "$agent_wrapper")
  if [[ ! -d $libexec ]]; then
    run install -d -m 0755 "$libexec"
    put_file "$agent_libexec_marker" 0644 "# scale-agent created $libexec; rollback-scale-agent removes it when empty."
  fi
  put_file "$agent_wrapper" 0755 "$(render_agent_wrapper)"
  local units_changed=false socket_changed=false
  put_file "/etc/systemd/system/$agent_service_unit" 0644 "$(render_agent_service "${group:-GROUP}" "$state")"
  if "$file_changed"; then units_changed=true; fi
  put_file "/etc/systemd/system/$agent_socket_unit" 0644 "$(render_agent_socket "${group:-GROUP}")"
  if "$file_changed"; then units_changed=true socket_changed=true; fi
  if "$units_changed"; then run systemctl daemon-reload; fi
  if systemctl is-active --quiet "$agent_socket_unit" 2>/dev/null; then
    if "$socket_changed"; then run systemctl restart "$agent_socket_unit"; fi
  else
    run systemctl start "$agent_socket_unit"
  fi
  if "$dry_run"; then finish_changes; return; fi

  say 'Verify'
  systemctl is-active --quiet "$agent_socket_unit" || die "$agent_socket_unit is not active. Check journalctl -u $agent_socket_unit."
  [[ -S $agent_socket_path && $(stat -c '%U:%G %a' "$agent_socket_path") == "$agent_user:$group 600" ]] ||
    die "$agent_socket_path is not a 0600 socket of $agent_user:$group."
  ok "$agent_socket_path: $agent_user only; each connection starts the agent in $kernel_slice"
  ok "forced command for the controller key: $agent_wrapper"
  if ((changes == 0)); then
    printf '\nNothing changed: the scale agent already matches.\n'
  else
    printf '\nDone: %d change(s).\n' "$changes"
  fi
}

cmd_rollback_scale_agent() {
  require_root
  take_lock
  say 'Remove the scale agent'
  # Stop the socket first, so no connection can start an instance between the check and removal.
  local socket_active=false
  if systemctl is-active --quiet "$agent_socket_unit" 2>/dev/null; then
    socket_active=true
    run systemctl stop "$agent_socket_unit"
  fi
  if agent_idle; then
    clean_agent_tmp
  elif "$dry_run"; then
    precondition "$agent_busy_reason"
  else
    # Put the socket back as it was before refusing.
    if "$socket_active"; then systemctl start "$agent_socket_unit" || true; fi
    die "$agent_busy_reason. Nothing removed; $agent_socket_unit is $(systemctl is-active "$agent_socket_unit" 2>/dev/null || true)."
  fi
  remove_file "/etc/systemd/system/$agent_socket_unit"
  # The stop above removed the socket file (RemoveOnStop); one left by an older unit stays. A dry
  # run did not stop an active socket, whose file the stop would remove.
  if [[ -S $agent_socket_path ]] && ! { "$dry_run" && "$socket_active"; }; then
    run rm -f -- "$agent_socket_path"
  fi
  remove_file "/etc/systemd/system/$agent_service_unit"
  remove_file "$agent_wrapper"
  if [[ -f $agent_libexec_marker ]]; then
    local libexec
    libexec=$(dirname "$agent_wrapper")
    if [[ -d $libexec && -z $(ls -A "$libexec") ]]; then run rmdir "$libexec"; fi
    remove_file "$agent_libexec_marker"
  fi
  remove_file "$agent_env_file"
  # The instances' TMPDIR parent, emptied by clean_agent_tmp above.
  if [[ -d $agent_tmp_root ]] && { "$dry_run" || [[ -z $(ls -A "$agent_tmp_root") ]]; }; then
    run rmdir "$agent_tmp_root"
  fi
  if [[ -d $agent_config_dir && -z $(ls -A "$agent_config_dir") ]]; then run rmdir "$agent_config_dir"; fi
  if "$removed"; then
    run systemctl daemon-reload
    systemctl reset-failed "$agent_socket_unit" 'capybara-scale-agent@*' 2>/dev/null || true
  fi
  finish_changes
  if ! "$dry_run" && ((changes == 0)); then printf '\nNothing changed: no scale agent remains.\n'; fi
}

case "$command" in
  precheck) cmd_precheck ;;
  inventory) cmd_inventory ;;
  compare) cmd_compare ;;
  preflight) cmd_preflight ;;
  cgroup-v2) cmd_cgroup_v2 ;;
  engine) cmd_engine ;;
  state) cmd_state ;;
  runtime) cmd_runtime ;;
  compose) cmd_compose ;;
  rollback-compose) cmd_rollback_compose ;;
  rollback-engine) cmd_rollback_engine ;;
  rollback-state) cmd_rollback_state ;;
  rollback-cgroup) cmd_rollback_cgroup ;;
  load-engine) cmd_load_engine ;;
  rollback-load-engine) cmd_rollback_load_engine ;;
  scale-agent) cmd_scale_agent ;;
  rollback-scale-agent) cmd_rollback_scale_agent ;;
  *) die "Unknown command: $command (see --help)" ;;
esac
