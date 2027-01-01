#!/usr/bin/env bash
# Provision the disposable Ubuntu development host described in README.md.
set -Eeuo pipefail
# Disable tracing even when the caller used bash -x.
set +x
umask 077

project=capybara-isolation-vm
service=capybara-isolation-engine.service
engine_group=capybara-isolate-engine
stage_group=capybara-isolate-stage
remap=capybara-isolate-remap
engine_socket_dir=/run/capybara-isolation-engine/socket
engine_socket=$engine_socket_dir/engine.sock
state_mount=/srv/cap-isolate
image_file=/var/lib/capybara-isolation-vm/state.ext4
work_dir="$HOME/.local/state/$project"
node_version=24.22.1
repo_url=https://github.com/capybara-hq/core.git
registry=127.0.0.1:15000
pg_port=15432
redis_port=16379
s3_port=18333
kernel_port=18080

say() { printf '\n==> %s\n' "$*"; }
die() { printf 'isolation-vm: %s\n' "$*" >&2; exit 1; }
usage() {
  cat <<'USAGE'
Usage: setup.sh [--repo PATH] [--update] [--prepare-only] [--dry-run]
  --repo PATH      Use this checkout (clone core there if it does not exist).
  --update         Fast-forward the checkout from its configured upstream.
  --prepare-only   Provision and migrate without running the foreground kernel.
  --dry-run        Print the plan without sudo, network calls or filesystem writes.
USAGE
}

repo=
update=false
start_kernel=true
dry_run=false
while (($#)); do
  case "$1" in
    --repo) [[ $# -ge 2 && -n $2 && $2 != -* ]] || die '--repo needs a path'; repo=$2; shift ;;
    --update) update=true ;;
    --prepare-only) start_kernel=false ;;
    --dry-run) dry_run=true ;;
    -h|--help) usage; exit 0 ;;
    *) die "Unknown option: $1" ;;
  esac
  shift
done

detect_target() {
  # shellcheck source=/dev/null
  . /etc/os-release
  case "${ID:-}/${VERSION_ID:-}" in
    ubuntu/24.04) suite=noble ;;
    ubuntu/26.04) suite=resolute ;;
    *) die 'Supported releases are Ubuntu 24.04 and 26.04 LTS.' ;;
  esac
  case "$(uname -m)" in
    x86_64) arch=amd64; node_arch=x64 ;;
    aarch64) arch=arm64; node_arch=arm64 ;;
    *) die 'Supported architectures are amd64 and arm64.' ;;
  esac
}
if "$dry_run"; then
  if [[ -r /etc/os-release ]] && grep -q '^ID=ubuntu$' /etc/os-release; then
    detect_target
    say "Target Ubuntu $VERSION_ID ($suite), $arch."
  else
    say 'Target Ubuntu 24.04 (noble) or 26.04 (resolute), amd64 or arm64.'
  fi
  say 'Check systemd, cgroup v2 and user namespaces.'
  say 'Install Docker Engine and Compose from the matching Docker suite or Ubuntu packages.'
  say 'Clone or reuse the checkout.'
  if "$update"; then say 'Fast-forward the checkout from its upstream.'; fi
  say 'Install the CPU-weighted slices: capybara.slice 1000; kernel 400, data 400, lanes 100 inside it.'
  say 'Provision the dedicated userns-remapped Engine and verify both Engines.'
  say 'Mount the bounded ext4 state image and provision separate live and test staging directories.'
  say 'Install the pinned Node and pnpm, then install workspace dependencies.'
  say 'Build the native extension runtime, resolve its digest, and load it on the dedicated Engine.'
  say 'Start PostgreSQL, Valkey, object storage, the Engine guard and HAProxy on the default Engine.'
  say 'Provision PostgreSQL roles, migrate, install the bootstrap pins, and write private kernel and harness environment files.'
  if "$start_kernel"; then
    say 'Start the kernel in the foreground.'
    say 'The kernel runs in capybara-kernel.slice (systemd-run).'
  fi
  exit 0
fi

[[ $EUID -ne 0 ]] || die 'Run as a regular Ubuntu user with sudo access.'
[[ $(uname -s) == Linux && -r /etc/os-release && -d /run/systemd/system ]] ||
  die 'Use an Ubuntu Server host booted with systemd.'
detect_target
[[ $(stat -fc '%T' /sys/fs/cgroup) == cgroup2fs ]] || die 'Boot Linux with cgroup v2.'
for controller in cpu memory pids; do
  [[ " $(</sys/fs/cgroup/cgroup.controllers) " == *" $controller "* ]] ||
    die "Missing cgroup v2 controller: $controller"
done
[[ ! -r /proc/sys/user/max_user_namespaces || $(</proc/sys/user/max_user_namespaces) -gt 0 ]] ||
  die 'This host has disabled user namespaces.'
say "Ubuntu $VERSION_ID ($suite), $arch, kernel $(uname -r)"
if [[ -r /proc/sys/kernel/apparmor_restrict_unprivileged_userns ]]; then
  printf 'AppArmor unprivileged userns restriction: %s (kept as configured)\n' \
    "$(< /proc/sys/kernel/apparmor_restrict_unprivileged_userns)"
fi

install_docker() {
  sudo apt-get update
  sudo apt-get install -y ca-certificates curl e2fsprogs git iproute2 jq openssl uidmap xz-utils
  # Keep the installed Engine family. Mixing the Ubuntu and Docker CE packages can remove an Engine.
  if [[ $(dpkg-query -W -f='${db:Status-Status}' docker.io 2>/dev/null) == installed ]]; then
    sudo apt-get install -y docker-buildx docker-compose-v2
  elif [[ ! -x /usr/bin/dockerd ]] || ! docker compose version >/dev/null 2>&1 ||
    ! docker buildx version >/dev/null 2>&1; then
    local apt_url=https://download.docker.com/linux/ubuntu status
    status=$(curl -sS -L --max-time 30 -o /dev/null -w '%{http_code}' "$apt_url/dists/$suite/InRelease")
    case "$status" in
      200)
        if [[ $(apt-cache policy docker-ce) != *"$apt_url $suite/stable"* ]]; then
          sudo install -d -m 0755 /etc/apt/keyrings
          curl -fsSL "$apt_url/gpg" | sudo tee /etc/apt/keyrings/capybara-docker.asc >/dev/null
          sudo chmod 0644 /etc/apt/keyrings/capybara-docker.asc
          printf 'deb [arch=%s signed-by=/etc/apt/keyrings/capybara-docker.asc] %s %s stable\n' \
            "$arch" "$apt_url" "$suite" |
            sudo tee /etc/apt/sources.list.d/capybara-docker.list >/dev/null
          sudo apt-get update
        fi
        sudo apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
        ;;
      404)
        if [[ $(dpkg-query -W -f='${db:Status-Status}' docker-ce 2>/dev/null) == installed ]]; then
          die "Docker CE is installed and its $suite suite is unavailable. Restore CE package sources before retrying."
        fi
        say "Docker has no $suite suite yet. Using Ubuntu's Docker packages."
        sudo apt-get install -y docker.io docker-buildx docker-compose-v2
        ;;
      *) die "Could not verify the Docker apt suite (HTTP $status)." ;;
    esac
  fi
  [[ -x /usr/bin/dockerd ]] || die 'Docker must provide /usr/bin/dockerd.'
  sudo systemctl enable --now docker.service
}

# Explicitly select the two local daemons. Never use an inherited Docker context or CAPYBARA_ config.
docker_default() { env -i HOME="$HOME" PATH="$PATH" docker --host unix:///run/docker.sock "$@"; }
docker_isolated() { env -i HOME="$HOME" PATH="$PATH" docker --host "unix://$engine_socket" "$@"; }

mkdir -p "$work_dir"
work_dir=$(realpath "$work_dir")
chmod 0700 "$work_dir"
exec 9>"$work_dir/setup.lock"
flock -n 9 || die 'Setup is already running for this user.'

say 'Install Docker and prepare operator groups'
install_docker
getent group "$engine_group" >/dev/null || sudo groupadd --system "$engine_group"
if ! getent group "$stage_group" >/dev/null; then
  ! getent group 10001 >/dev/null || die 'GID 10001 is already allocated; use a clean development host.'
  sudo groupadd --gid 10001 "$stage_group"
fi
[[ $(getent group "$stage_group" | cut -d: -f3) == 10001 ]] || die 'The stage group must be GID 10001.'
for group in docker "$engine_group" "$stage_group"; do
  if [[ " $(id -nG) " != *" $group "* ]]; then
    sudo usermod -aG "$group" "$(id -un)"
    refresh_groups=true
  fi
done
[[ ${refresh_groups:-false} == false ]] ||
  die 'Groups added. Sign out and back in, then run this command again.'

[[ -z $(ss -Hltn "sport = :$kernel_port") ]] ||
  die "TCP port $kernel_port is in use. Stop the VM kernel before re-running setup."

say 'Prepare the checkout'
if [[ -z $repo ]]; then
  repo=$(git -C "$(dirname "${BASH_SOURCE[0]}")" rev-parse --show-toplevel 2>/dev/null) ||
    repo="$HOME/src/capybara-core"
fi
if [[ ! -e $repo ]]; then
  mkdir -p "$(dirname "$repo")"
  git clone -- "$repo_url" "$repo"
else
  [[ -e $repo/.git ]] || die "$repo is not a checkout."
  if "$update"; then
    git -C "$repo" pull --ff-only
  fi
fi
cd "$repo"
[[ -f docker/compose.extension-isolation.yaml && -f docker/kernel.Dockerfile ]] ||
  die 'Use a Capybara core checkout that contains the isolation stack.'
repo=$(pwd -P)
[[ $work_dir/ != "$repo/"* ]] || die 'Keep setup state and credentials outside the Docker build context.'

# Upgrade the exact files emitted by earlier setups (one sed edit of the current file each).
# Leave operator edits for manual review.
engine_upgrade=false
check_engine_file() {
  local source=$1 target=$2 legacy_edit
  shift 2
  if sudo test -L "$target"; then
    die "Refusing a symlink at $target."
  fi
  if ! sudo test -e "$target" || sudo cmp -s "$source" "$target"; then
    return
  fi
  for legacy_edit in "$@"; do
    if sed "$legacy_edit" "$source" | sudo cmp -s - "$target"; then
      engine_upgrade=true
      return
    fi
  done
  die "$target already exists with different contents."
}

say 'Start a separate user-namespaced Docker Engine'
if ! id "$remap" >/dev/null 2>&1; then
  # A regular, locked account gets subordinate allocations on both supported releases.
  sudo useradd -U -M -d /nonexistent -s /usr/sbin/nologin "$remap"
fi
for mapping in /etc/subuid /etc/subgid; do
  awk -F: -v name="$remap" '$1 == name && $2 > 0 && $3 >= 65536 { ok=1 } END { exit !ok }' "$mapping" ||
    die "Allocate at least 65536 non-zero subordinate IDs to $remap in $mapping."
done
docker_default info --format '{{json .SecurityOptions}}' |
  jq -e 'all(.[]; (startswith("name=userns") or startswith("name=rootless")) | not)' >/dev/null ||
  die 'The default Engine must use host UIDs for PostgreSQL and the Compose guard.'
sudo install -d -m 0755 /etc/capybara-isolation-vm /var/lib/capybara-isolation-vm
engine_files="$repo/tools/dev/isolation-vm"
daemon_config=/etc/capybara-isolation-vm/daemon.json
unit_file="/etc/systemd/system/$service"
# Measure the bridge used by the default daemon, usually docker0, before touching the second service.
default_bridge=$(docker_default network inspect bridge --format '{{json .Options}}' |
  jq -er '."com.docker.network.bridge.name" // "docker0"')
bridge_index() {
  ip -j link show dev "$default_bridge" | jq -er '.[0].ifindex'
}
default_bridge_index=$(bridge_index) ||
  die "The default Engine bridge $default_bridge is missing. See the VM guide for recovery."
# Before #2410 the socket lived directly in /run/capybara-isolation-engine; before #1519 sandboxes
# ran in system.slice (no cgroup-parent); before that docker0 was removed.
check_engine_file "$engine_files/daemon.json" "$daemon_config" \
  's|/run/capybara-isolation-engine/socket/engine.sock|/run/capybara-isolation-engine/engine.sock|' \
  's|/run/capybara-isolation-engine/socket/engine.sock|/run/capybara-isolation-engine/engine.sock|; /"cgroup-parent"/d' \
  's|/run/capybara-isolation-engine/socket/engine.sock|/run/capybara-isolation-engine/engine.sock|; /"cgroup-parent"/d; s/"bridge": "capyiso0"/"bridge": "none"/'
check_engine_file "$engine_files/$service" "$unit_file" \
  's/ containerd\.service//; /^Before=docker\.service$/d; /^ExecStartPre=\/usr\/bin\/install /d; /^RuntimeDirectoryPreserve=yes$/d' \
  's/ containerd\.service//; /^Before=docker\.service$/d; /^ExecStartPre=/d; /^RuntimeDirectoryPreserve=yes$/d'
if "$engine_upgrade"; then
  say 'Upgrade the dedicated Engine configuration'
  sudo systemctl stop "$service"
fi
# CPU weights as on a production host (docker/isolation-host/README.md, CPU weights): lanes go to
# capybara-lanes.slice through the Engine's cgroup-parent, PostgreSQL and Valkey to
# capybara-data.slice, and the kernel started below to capybara-kernel.slice.
slices=(capybara.slice capybara-kernel.slice capybara-data.slice capybara-lanes.slice)
for slice in "${slices[@]}"; do
  ! sudo test -L "/etc/systemd/system/$slice" || die "Refusing a symlink at /etc/systemd/system/$slice."
  sudo install -C -m 0644 "$engine_files/$slice" "/etc/systemd/system/$slice"
done
sudo install -C -m 0644 "$engine_files/daemon.json" "$daemon_config"
sudo install -C -m 0644 "$engine_files/$service" "$unit_file"
sudo systemctl daemon-reload
sudo systemctl start "${slices[@]}"
sudo systemctl enable --now "$service" || die "Check sudo journalctl -u $service for the startup error."

say 'Verify the default Engine bridge and container startup'
[[ $(bridge_index) == "$default_bridge_index" ]] ||
  die "The default Engine bridge $default_bridge disappeared or was replaced."
docker_default run --rm --network bridge alpine:3.23 true ||
  die 'The default Engine could not start a container on its bridge.'

say 'Verify the dedicated Engine against the host preflight'
socket_gid=$(stat -Lc '%g' "$engine_socket")
[[ -S $engine_socket && $socket_gid -gt 0 && $socket_gid == "$(getent group "$engine_group" | cut -d: -f3)" ]] ||
  die 'The dedicated Unix socket must use its own non-zero group ID.'
printf 'Dedicated Engine socket GID: %s\n' "$socket_gid"
default_engine_id=$(docker_default info --format '{{.ID}}')
[[ -n $default_engine_id ]] || die 'The default Engine did not report its identity.'
curl --noproxy '*' -fsS --max-time 5 --unix-socket "$engine_socket" http://localhost/v1.44/info |
  jq -e --arg default "$default_engine_id" '
    select(.ID != "" and .ID != null and .ID != $default and .OSType == "linux" and
      .CgroupVersion == "2" and .CgroupDriver == "systemd" and
      .CpuCfsQuota and .CpuCfsPeriod and .MemoryLimit and .SwapLimit and .PidsLimit and
      (.SecurityOptions | index("name=seccomp,profile=builtin")) != null and
      (.SecurityOptions | index("name=userns")) != null) |
    {ID, OSType, CgroupVersion, CgroupDriver, SecurityOptions,
     CpuCfsQuota, CpuCfsPeriod, MemoryLimit, SwapLimit, PidsLimit}' ||
  die 'Dedicated Engine preflight failed. Check cgroups, seccomp and the userns-remap configuration.'

say 'Mount the bounded guard filesystem'
! getent passwd 10002 >/dev/null || die 'UID 10002 is already in use; the Compose guard needs it.'
[[ $(realpath -m "$state_mount") == "$state_mount" ]] || die "$state_mount must be canonical."
if ! mountpoint -q "$state_mount"; then
  sudo install -d -m 0755 "$state_mount"
  [[ -z $(sudo find "$state_mount" -mindepth 1 -maxdepth 1 -print -quit) ]] ||
    die "Refusing to mount over files in $state_mount."
  if ! sudo test -e "$image_file"; then
    (
      new_image=$(sudo mktemp "${image_file}.XXXXXX")
      trap 'sudo rm -f "$new_image"' EXIT
      sudo fallocate -l 4G "$new_image"
      sudo mkfs.ext4 -q -F "$new_image"
      sudo mv -n "$new_image" "$image_file"
    )
  fi
  if ! sudo test -f "$image_file" || sudo test -L "$image_file"; then
    die 'The state image must be a regular file.'
  fi
  [[ $(sudo blkid -p -s TYPE -o value "$image_file") == ext4 ]] ||
    die 'The existing state image is not ext4.'
  sudo mount -o loop,nodev,nosuid "$image_file" "$state_mount"
fi
mount_source=$(findmnt -n -M "$state_mount" -o SOURCE)
[[ $(sudo losetup -l -n -O BACK-FILE "$mount_source") == "$image_file" ]] ||
  die "The filesystem mounted at $state_mount is not the managed loop image."
findmnt -n -M "$state_mount" -o TARGET,SOURCE,FSTYPE,SIZE
live_state="$state_mount/live"
test_state="$state_mount/test"
for directory in "$live_state" "$live_state/stage" "$live_state/binds" "$test_state" "$test_state/stage" "$test_state/binds"; do
  [[ ! -L $directory ]] || die "Refusing a symlink at $directory."
  if [[ -e $directory && $(findmnt -n -T "$directory" -o TARGET) != "$state_mount" ]]; then
    die "Unexpected mount beneath $state_mount at $directory."
  fi
done
sudo install -d -m 0755 -o 10002 -g 10002 "$live_state" "$live_state/binds"
# The host kernel writes as the operator, so new 0640 archives must inherit the guard's group.
sudo install -d -m 2770 -o 10002 -g 10001 "$live_state/stage"
sudo install -d -m 0755 -o "$(id -u)" -g "$(id -g)" "$test_state" "$test_state/stage" "$test_state/binds"
for directory in "$live_state/stage" "$live_state/binds" "$test_state/stage" "$test_state/binds"; do
  [[ $(findmnt -n -T "$directory" -o TARGET) == "$state_mount" ]] ||
    die "Unexpected mount beneath $state_mount at $directory."
done

say 'Install the Node and pnpm toolchain'
node_dir="$work_dir/node-v$node_version-linux-$node_arch"
if [[ ! -x $node_dir/bin/node ]]; then
  archive="${node_dir##*/}.tar.xz"
  dist="https://nodejs.org/dist/v$node_version"
  (
    temp=$(mktemp -d "$work_dir/download.XXXXXX")
    trap 'rm -f "$temp/$archive" "$temp/SHASUMS256.txt"; rmdir "$temp"' EXIT
    cd "$temp"
    curl -fsSLO "$dist/$archive"
    curl -fsSLO "$dist/SHASUMS256.txt"
    awk -v archive="$archive" '$2 == archive {print}' SHASUMS256.txt | sha256sum -c -
    tar -xJf "$archive" -C "$work_dir"
  )
fi
export PATH="$node_dir/bin:$PATH"
pnpm_version=$(node -p 'require("./package.json").packageManager.match(/^pnpm@([^+]+)/)[1]')
if [[ ! -x $node_dir/bin/pnpm ]] || [[ $(pnpm --version) != "$pnpm_version" ]]; then
  npm install --global --prefix "$node_dir" "pnpm@$pnpm_version"
fi
pnpm install --frozen-lockfile

# The dev stack has its own project and loopback ports. The API role entries only make the
# production overlay structurally valid; this stack serves the kernel directly from the checkout.
pg_socket_dir="$state_mount/pg"
[[ ! -L $pg_socket_dir ]] || die "Refusing a symlink at $pg_socket_dir."
if [[ ! -d $pg_socket_dir ]]; then
  sudo install -d -m 0777 "$pg_socket_dir"
fi
vm_compose="$repo/tools/dev/isolation-vm/compose.vm.yaml"
guard_compose="$repo/tools/dev/isolation-vm/compose.guard.yaml"
# First compose invocation has no image digest yet and uses only the dev stack.
base_compose() {
  docker_default compose --project-name "$project" --env-file "$work_dir/compose.env" \
    -f "$repo/docker/compose.dev.yaml" -f "$vm_compose" "$@"
}
isolation_compose() {
  docker_default compose --project-name "$project" --env-file "$work_dir/compose.env" \
    -f "$repo/docker/compose.dev.yaml" -f "$vm_compose" \
    -f "$repo/docker/compose.extension-isolation.yaml" -f "$guard_compose" \
    --profile extension-isolation "$@"
}
secret() {
  local file="$work_dir/$1" value
  [[ ! -L $file ]] || die "Refusing a symlink at $file."
  if [[ ! -e $file ]]; then
    value=$(openssl rand "$2" 32)
    printf '%s\n' "$value" >"$file"
  fi
  chmod 0600 "$file"
  cat "$file"
}
if [[ ! -e $work_dir/db-admin ]] && docker_default volume inspect "${project}_pgdata" >/dev/null 2>&1; then
  die "Restore the existing PostgreSQL credential in $work_dir/db-admin before re-running."
fi
pg_admin=$(secret db-admin -hex)
[[ $pg_admin =~ ^[0-9a-f]{64}$ ]] || die 'Invalid persisted PostgreSQL bootstrap credential.'
printf 'CAPYBARA_VM_PG_PASSWORD=%s\n' "$pg_admin" >"$work_dir/compose.env"

say 'Build and preload the native runtime image'
base_compose up -d registry
trap 'base_compose stop registry >/dev/null 2>&1 || true' EXIT
curl --noproxy '*' -fsS --max-time 10 --retry 5 --retry-all-errors \
  "http://$registry/v2/" >/dev/null || die 'The private build registry did not start.'
tag="$registry/capybara-extension-runtime:vm"
docker_default buildx build --builder default --platform "linux/$arch" --load \
  --target extension-runtime -f docker/kernel.Dockerfile -t "$tag" .
docker_default push "$tag"
digest=$(curl --noproxy '*' -fsSI --max-time 10 \
  -H 'Accept: application/vnd.oci.image.index.v1+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json, application/vnd.docker.distribution.manifest.list.v2+json' \
  "http://$registry/v2/capybara-extension-runtime/manifests/vm" |
  awk 'tolower($1) == "docker-content-digest:" { gsub(/\r/, "", $2); sub(/^sha256:/, "", $2); print $2 }')
[[ $digest =~ ^[0-9a-f]{64}$ ]] || die 'Could not verify the runtime manifest digest.'
digest_ref="${tag%:*}@sha256:$digest"
docker_default pull --platform "linux/$arch" "$digest_ref"
docker_isolated pull --platform "linux/$arch" "$digest_ref"
runtime_image=$(docker_isolated image inspect "$digest_ref" --format '{{.Id}}')
[[ $runtime_image =~ ^sha256:[0-9a-f]{64}$ ]] || die 'Could not read the runtime image ID.'
# Exercise a real sandbox user and the built-in seccomp profile, even on hosts with newer AppArmor defaults.
# The CPU limit has the guard's shape, a 10 ms CFS period (#1519).
# shellcheck disable=SC2016 # expanded by the sandbox shell
sandbox_probe=$(docker_isolated run --rm --pull never --network none --cap-drop ALL \
  --security-opt no-new-privileges --memory 128m --memory-swap 128m --pids-limit 32 \
  --cpu-period 10000 --cpu-quota 10000 --entrypoint /bin/sh "$runtime_image" -ec \
  'id -u; cat /proc/self/uid_map; grep "^Seccomp:" /proc/self/status; echo "cpu.max $(cat /sys/fs/cgroup/cpu.max)"') ||
  die "A remapped sandbox could not start. Check sudo journalctl -u $service and AppArmor audit logs."
awk '
  NR == 1 { nonroot = ($1 == 10001) }
  NR > 1 && NF == 3 && $1 == 0 && $2 > 0 && $3 > 10001 { mapped = 1 }
  $1 == "Seccomp:" && $2 == 2 { filtered = 1 }
  $1 == "cpu.max" && $2 == 10000 && $3 == 10000 { cpu = 1 }
  END { exit !(nonroot && mapped && filtered && cpu) }
' <<<"$sandbox_probe" || die 'The sandbox probe did not see UID remapping, seccomp filtering and a 10 ms CPU period.'
# Lanes weigh against the kernel inside capybara.slice: the host cgroup namespace shows the path.
lane_cgroup=$(docker_isolated run --rm --pull never --network none --cap-drop ALL --cgroupns host \
  --entrypoint /bin/cat "$runtime_image" /proc/self/cgroup) ||
  die 'The cgroup probe sandbox could not start.'
[[ $lane_cgroup == 0::/capybara.slice/capybara-lanes.slice/* ]] ||
  die "Sandboxes run in ${lane_cgroup#0::}, not capybara-lanes.slice: check cgroup-parent in $daemon_config."
cat >>"$work_dir/compose.env" <<ENV
CAPYBARA_IMAGE_PREFIX=$registry/
CAPYBARA_VERSION=vm
CAPYBARA_EXTENSION_GUARD_DIGEST=$digest
CAPYBARA_EXTENSION_ENGINE_SOCKET_DIR=$engine_socket_dir
CAPYBARA_EXTENSION_ENGINE_SOCKET_GID=$socket_gid
CAPYBARA_EXTENSION_ENGINE_STATE_DIRECTORY=$live_state
CAPYBARA_EXTENSION_RUNTIME_IMAGE_ID=$runtime_image
ENV

say 'Start PostgreSQL, Valkey, object storage, the Engine guard and HAProxy'
isolation_compose config --quiet
# HAProxy is stateless; recreate it so a rerun never keeps a container built from an older config.
isolation_compose rm -sf extension-engine-proxy >/dev/null
isolation_compose up -d --wait --wait-timeout 120 postgres valkey seaweedfs \
  extension-engine-proxy
isolation_compose run --rm -T createbuckets
base_compose stop registry
trap - EXIT
proxy_id=$(isolation_compose ps -q extension-engine-proxy)
proxy_ip=$(docker_default inspect "$proxy_id" --format '{{json .NetworkSettings.Networks}}' |
  jq -er --arg network "${project}_extension-engine" '.[$network].IPAddress | select(. != "")')
engine_url="http://$proxy_ip:2375"
# The guard refuses requests without an owner header (64 hex characters, like the kernel's).
curl --noproxy '*' -fsS --max-time 15 --retry 5 --retry-all-errors \
  -H "x-capybara-extension-owner: $(openssl rand -hex 32)" "$engine_url/v1.44/info" >/dev/null || die 'The Compose HAProxy cannot reach the guard.'
pg_socket="$pg_socket_dir/.s.PGSQL.5432"
[[ -S $pg_socket ]] || die 'PostgreSQL did not publish the upstream Unix socket.'

say 'Provision dedicated PostgreSQL credentials and migrate'
owner_password=$(secret db-owner -hex)
runtime_password=$(secret db-runtime -hex)
provisioner_password=$(secret db-provisioner -hex)
master_key=$(secret master-key -base64)
[[ $master_key =~ ^[A-Za-z0-9+/]{43}=$ ]] || die 'Invalid persisted master key.'
for value in "$owner_password" "$runtime_password" "$provisioner_password"; do
  [[ $value =~ ^[0-9a-f]{64}$ ]] || die 'Invalid persisted PostgreSQL role credential.'
done
{
  for role in owner runtime provisioner; do
    key="${role}_password"
    printf "SELECT set_config('capybara.bootstrap_%s_password', '%s', true) IS NOT NULL AS configured \\\\gset\n" \
      "$role" "${!key}"
  done
  cat docker/db-roles.sql
  # Split roles refuse a cluster with another database open to PUBLIC (extension logins are
  # cluster-wide roles): this disposable cluster's maintenance database too.
  printf 'REVOKE CONNECT ON DATABASE postgres FROM PUBLIC;\n'
} | base_compose exec -T postgres psql -X -q -U capybara -d capybara \
  --set=ON_ERROR_STOP=1 --set=VERBOSITY=terse --single-transaction --file=- \
  >"$work_dir/db-roles.log" 2>&1 || die "Database bootstrap failed. Inspect $work_dir/db-roles.log privately."

# Extension logins and their sealed passwords are the kernel's (extension_db_logins): migrate
# converts the database to split roles and the reconcile below provisions each login through
# capybara_provisioner. The isolated gate authenticates upstream for the child, which never holds
# the password.
mkdir -p "$work_dir/archives"
fixture=isolation-load-connector
pnpm exec tsx --tsconfig tsconfig.base.json --conditions=@capybara-hq/source \
  packages/plugin-tools/src/cli.ts pack "packages/testing/fixtures/extensions/$fixture" --out "$work_dir/archives"
archive_name=$(jq -er '(.name | ltrimstr("@") | sub("/"; "-")) + "-" + .version + ".tgz"' \
  "packages/testing/fixtures/extensions/$fixture/package.json")
[[ -f $work_dir/archives/$archive_name ]] || die 'The packed fixture archive is missing.'
archives=$(jq -cn --arg archive "$work_dir/archives/$archive_name" '[$archive]')
kernel_env="$work_dir/kernel.env"
cat >"$kernel_env" <<ENV
CAPYBARA_DB__URL=postgres://capybara_runtime:$runtime_password@127.0.0.1:$pg_port/capybara
CAPYBARA_DB__PROVISIONER_URL=postgres://capybara_provisioner:$provisioner_password@127.0.0.1:$pg_port/capybara
CAPYBARA_DB__RLS=enforce
CAPYBARA_REDIS__URL=redis://127.0.0.1:$redis_port
CAPYBARA_MASTER_KEY=$master_key
CAPYBARA_HTTP__PORT=$kernel_port
CAPYBARA_AUTH__COOKIE_SECURE=false
CAPYBARA_EXTENSION_PERMISSIONS__AUTO_APPROVE=true
CAPYBARA_EXTENSION_HOST__DIR="$work_dir/cache"
CAPYBARA_EXTENSION_HOST__ISOLATION__ENGINE_URL=$engine_url
CAPYBARA_EXTENSION_HOST__ISOLATION__IMAGE=$runtime_image
CAPYBARA_EXTENSION_HOST__ISOLATION__SOCKET_DIR=$live_state/stage
CAPYBARA_EXTENSION_HOST__ISOLATION__POSTGRES_SOCKET=$pg_socket
CAPYBARA_EXTENSIONS='$archives'
CAPYBARA_EXTENSION_CONFIG__OBJECT_STORE_S3__ENDPOINT=http://127.0.0.1:$s3_port
CAPYBARA_EXTENSION_CONFIG__OBJECT_STORE_S3__REGION=us-east-1
CAPYBARA_EXTENSION_CONFIG__OBJECT_STORE_S3__BUCKET=capybara
CAPYBARA_EXTENSION_CONFIG__OBJECT_STORE_S3__ACCESS_KEY_ID=capybara
CAPYBARA_EXTENSION_CONFIG__OBJECT_STORE_S3__SECRET_ACCESS_KEY=capybara-secret
CAPYBARA_EXTENSION_CONFIG__OBJECT_STORE_S3__FORCE_PATH_STYLE=true
CAPYBARA_NET__PRIVATE_ENDPOINTS__OBJECT_STORE__ORIGIN=http://127.0.0.1:$s3_port
CAPYBARA_NET__PRIVATE_ENDPOINTS__OBJECT_STORE__PLUGINS='["object-store-s3"]'
CAPYBARA_NET__PRIVATE_ENDPOINTS__OBJECT_STORE__ALLOW_LOOPBACK=true
ENV

# Pass the elevated URLs through a private, one-shot env file, never in command arguments.
(
  migrate_env=$(mktemp "$work_dir/migrate.XXXXXX")
  trap 'rm -f "$migrate_env"' EXIT
  cat "$kernel_env" >"$migrate_env"
  cat >>"$migrate_env" <<ENV
CAPYBARA_DB__MIGRATION_URL=postgres://capybara_owner:$owner_password@127.0.0.1:$pg_port/capybara
ENV
  env -i PATH="$PATH" HOME="$HOME" pnpm capybara --env-file "$migrate_env" migrate
)
# Install the bootstrap pins as compose init does, so the required isolated object store has its
# extension login before the kernel starts: start fails closed on a store whose login is not ready.
env -i PATH="$PATH" HOME="$HOME" pnpm capybara --env-file "$kernel_env" bootstrap
# Init's last database step: every active extension login provisioned and ready.
env -i PATH="$PATH" HOME="$HOME" pnpm capybara --env-file "$kernel_env" extensions db-login reconcile
cat >"$work_dir/test.env" <<ENV
unset DOCKER_CONTEXT CAPYBARA_TEST_PG_ADMIN_URL CAPYBARA_TEST_REDIS_URL
export DOCKER_HOST=unix:///run/docker.sock
export CAPYBARA_ISOLATION_LOAD_ENGINE_SOCKET=$engine_socket
export CAPYBARA_ISOLATION_LOAD_IMAGE=$runtime_image
export CAPYBARA_ISOLATION_LOAD_STATE_DIRECTORY=$test_state
ENV
printf "export PATH=%q:\"\$PATH\"\n" "$node_dir/bin" >>"$work_dir/test.env"

say 'Isolation VM is prepared'
printf 'Checkout: %s\nKernel settings: %s\nHarness settings: %s\n' \
  "$repo" "$kernel_env" "$work_dir/test.env"
if "$start_kernel"; then
  say "Starting the kernel in the foreground on TCP $kernel_port, in capybara-kernel.slice"
  # A transient unit as this user (with its groups), in this directory, with only PATH and HOME
  # from here; Ctrl+C reaches it through the terminal. systemd-run resolves the command itself.
  exec sudo systemd-run --quiet --pty --collect --slice=capybara-kernel.slice -p WorkingDirectory="$PWD" \
    --uid="$(id -u)" --gid="$(id -g)" --property=UMask=0027 \
    --setenv=PATH="$PATH" --setenv=HOME="$HOME" \
    "$(command -v pnpm)" capybara --env-file "$kernel_env" start
fi
