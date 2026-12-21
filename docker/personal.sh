#!/bin/sh
# A local, single-user deployment. Never load a server .env or a Compose override.
set +x
set -efu
umask 077
die() { echo "personal: $*" >&2; exit 1; }
case "$*" in
  ""|stop) ;;
  *) die "Usage: ./docker/personal.sh [stop]" ;;
esac
for tool in docker curl openssl uuidgen perl; do
  command -v "$tool" >/dev/null || die "Install $tool and retry."
done
case ${HOME:-} in /*) ;; *) die "Set HOME to your absolute home directory." ;; esac
cd -P "$(dirname "$0")"
project=capybara-personal
state=$HOME/.$project

# Compose --wait-timeout starts only after pulls and dependency jobs. Give
# the CLI and its plugin their own process group and bound the whole operation.
deadline=${PERSONAL_START_TIMEOUT:-600}
case $deadline in
  *[!0-9]*|0*|????*) die "Use a PERSONAL_START_TIMEOUT of 1 to 600 seconds." ;;
esac
[ "$deadline" -le 600 ] || die "Use a PERSONAL_START_TIMEOUT of 1 to 600 seconds."
bounded() {
  perl -MPOSIX=setpgid -e '
    use strict;
    my $seconds = shift;
    my $pid = fork();
    defined $pid or exit 1;
    if (!$pid) {
      setpgid(0, 0) or exit 1;
      exec @ARGV or exit 1;
    }
    # The parent can race with exec. The child also establishes its own group.
    setpgid($pid, $pid);
    my $aborted;
    $SIG{ALRM} = $SIG{INT} = $SIG{TERM} = $SIG{HUP} = sub {
      $aborted = 1;
      kill "KILL", -$pid;
    };
    alarm $seconds;
    while (waitpid($pid, 0) < 0) { exit 1 unless $!{EINTR}; }
    my $status = $?;
    alarm 0;
    exit($aborted ? 124 : $status ? 1 : 0);
  ' "$@"
}

# Resolve the active context without talking to the daemon. Pin that socket for
# all subsequent commands, including Compose, even if the active context changes.
if [ -z "${DOCKER_CONTEXT:-}" ] && [ -n "${DOCKER_HOST:-}" ]; then
  endpoint=$DOCKER_HOST
else
  endpoint=$(bounded 10 docker context inspect --format '{{.Endpoints.docker.Host}}' 2>/dev/null) ||
    die "Select a local Docker context and retry."
fi
case $endpoint in
  unix:///var/run/docker.sock|unix://"$HOME"/.docker/run/docker.sock) ;;
  *) die "Select the local Docker Desktop or default Unix socket. Remote Docker is refused." ;;
esac
unset DOCKER_CONTEXT DOCKER_TLS DOCKER_TLS_VERIFY DOCKER_CERT_PATH
export DOCKER_HOST="$endpoint"
unset COMPOSE_FILE COMPOSE_ENV_FILES COMPOSE_PROFILES COMPOSE_PROJECT_NAME COMPOSE_COMPATIBILITY
export COMPOSE_DISABLE_ENV_FILE=1
bounded 10 docker compose version >/dev/null 2>&1 || die "Install the latest Docker Compose plugin."
engine=$(bounded 10 docker info --format '{{.ID}}' 2>/dev/null) && [ -n "$engine" ] ||
  die "Start your local Docker Engine and retry."

# Read the image tag and the reviewed, non-isolated bootstrap batch from this release.
PERSONAL_VERSION=$(sed -n 's/^  "version": "\([a-zA-Z0-9.-]*\)",$/\1/p' ../apps/capybara/package.json)
PERSONAL_REVIEW=$(sed -n 's/^    "not_configured": "\(bootstrap:v1:[0-9a-f]*\)",*$/\1/p' bootstrap-preseed.json)
[ -n "$PERSONAL_VERSION" ] && [ "${#PERSONAL_REVIEW}" -eq 77 ] ||
  die "Use a complete Capybara release checkout."

lock=$state.lock
mkdir "$lock" 2>/dev/null || die "Another launch may be active. If none is running, remove the empty $lock and retry."
trap 'rmdir "$lock"' EXIT
trap 'exit 1' HUP INT TERM

label='{{.Label "dev.capybara.personal"}}'
containers=$(bounded 10 docker ps -a --filter "label=com.docker.compose.project=$project" --format "id=$label") ||
  die "Check local Docker permissions and retry."
networks=$(bounded 10 docker network ls --filter "name=${project}_" --format "id=$label") ||
  die "Check local Docker network access and retry."
list_volumes() {
  bounded 10 docker volume ls --filter "name=${project}_" --format "{{.Name}} $label"
}
volumes=$(list_volumes) ||
  die "Check local Docker volume access and retry."

inconsistent() { die "Missing or inconsistent private state for this Docker Engine. Restore $state and its matching Docker volumes together."; }
conflict() { die "Conflicting Docker resources. Restore the matching $project state and select its original local Engine."; }
files='deployment-id master-key setup-token pg runtime owner provisioner s3-access s3-secret'
fingerprint() {
  # Bind the complete key set to this Engine. Nothing here is a recovery key.
  { printf '%s\n' "$engine"; cat $files; } | openssl dgst -sha256 -binary | openssl base64 -A
}
if [ ! -e "$state" ]; then
  [ -z "$containers$networks$volumes" ] || conflict
  [ "$#" -eq 0 ] || inconsistent
  mkdir "$state" || inconsistent
  (
    cd "$state"
    uuidgen | tr "[:upper:]" "[:lower:]" >deployment-id
    openssl rand -base64 32 >master-key
    for key in setup-token pg runtime owner provisioner s3-access s3-secret; do
      openssl rand -hex 24 >"$key"
    done
    fingerprint >fingerprint
  )
fi
private() {
  [ ! -L "$1" ] && [ "$(LC_ALL=C ls -nd "$1" | awk '{print substr($1,1,10),$3}')" = "$2 $(id -u)" ] || inconsistent
}
private "$state" drwx------
for key in $files fingerprint; do
  private "$state/$key" -rw-------
  [ -f "$state/$key" ] && [ -s "$state/$key" ] || inconsistent
done
[ "$(cd "$state" && fingerprint)" = "$(cat "$state/fingerprint")" ] || inconsistent
PERSONAL_ID=$(cat "$state/deployment-id")
export PERSONAL_ID PERSONAL_VERSION PERSONAL_REVIEW
for resource in $containers $networks; do
  [ "$resource" = "id=$PERSONAL_ID" ] || conflict
done
if [ -n "$volumes" ] || [ -e "$state/started" ]; then
  expected=$(for volume in pgdata seaweedfsdata valkeydata; do printf '%s_%s %s\n' "$project" "$volume" "$PERSONAL_ID"; done)
  [ "$(printf '%s\n' "$volumes" | sort)" = "$expected" ] || conflict
fi

# Export only to Compose. The model and container environments have file references.
compose() (
  PERSONAL_PG=$(cat "$state/pg")
  PERSONAL_RUNTIME=$(cat "$state/runtime")
  PERSONAL_OWNER=$(cat "$state/owner")
  PERSONAL_PROVISIONER=$(cat "$state/provisioner")
  PERSONAL_MASTER=$(cat "$state/master-key")
  PERSONAL_TOKEN=$(cat "$state/setup-token")
  PERSONAL_ACCESS=$(cat "$state/s3-access")
  PERSONAL_SECRET=$(cat "$state/s3-secret")
  export PERSONAL_PG PERSONAL_OWNER PERSONAL_RUNTIME PERSONAL_PROVISIONER
  export PERSONAL_MASTER PERSONAL_TOKEN PERSONAL_ACCESS PERSONAL_SECRET
  export PERSONAL_RUNTIME_URL="postgres://capybara_runtime:$PERSONAL_RUNTIME@postgres:5432/capybara"
  export PERSONAL_OWNER_URL="postgres://capybara_owner:$PERSONAL_OWNER@postgres:5432/capybara"
  export PERSONAL_PROVISIONER_URL="postgres://capybara_provisioner:$PERSONAL_PROVISIONER@postgres:5432/capybara"
  export PERSONAL_S3_JSON="{\"identities\":[{\"name\":\"capybara\",\"credentials\":[{\"accessKey\":\"$PERSONAL_ACCESS\",\"secretKey\":\"$PERSONAL_SECRET\"}],\"actions\":[\"Admin\",\"Read\",\"List\",\"Tagging\",\"Write\"]}]}"
  bounded "$deadline" docker compose --env-file /dev/null -p "$project" -f compose.personal.yaml "$@"
)
if [ "${1:-}" = stop ]; then
  compose stop >/dev/null 2>&1 || die "Could not stop. Check Docker and retry."
  echo "Stopped. Run ./docker/personal.sh to resume."
  exit 0
fi
echo "Starting personal mode. Extensions are not isolated. Full access trusts an extension with this whole deployment."
# A failed first launch can already have committed data. Only allow a
# volume-free retry if we can prove the attempt never left any volumes.
if [ -z "$volumes" ]; then
  (set -C; : >"$state/started") || inconsistent
fi
# Keep Compose diagnostics private even if a helper prints credentials.
output=$(compose up -d --wait --wait-timeout 300 2>&1) || {
  status=$?
  if [ -z "$volumes" ] && remaining=$(list_volumes) && [ -z "$remaining" ]; then
    rm "$state/started"
  fi
  [ "$status" -ne 124 ] || die "Startup timed out or was interrupted. Check Docker resources and registry access and retry."
  case "$output" in
    *"port is already allocated"*|*"address already in use"*|*"ports are not available"*|*"Ports are not available"*)
      die "Port 3080 is unavailable. Free 127.0.0.1:3080 and retry." ;;
    *unhealthy*) die "A service is unhealthy. Check Docker CPU, memory and disk space and retry." ;;
    *) die "Startup failed. Check Docker Compose, registry access and Docker resources, then retry." ;;
  esac
}
unset output
url=http://127.0.0.1:3080/setup
curl -q --noproxy '*' -fsS --max-time 10 -o /dev/null "$url" 2>/dev/null ||
  die "Web setup is not ready. Check Docker Desktop port forwarding and retry."
echo "Open $url"
echo "First setup only: enter the token from $state/setup-token privately."
echo "Follow README Quickstart to review model-fake and send echo:hello. No device is required."
echo "Stop with ./docker/personal.sh stop"
