#!/usr/bin/env bash
# Offline, disposable PG17 and directory-init smoke. No Engine socket, published ports or dev stack.
set -euo pipefail
cd "$(dirname "$0")/.."
tmp=$(mktemp -d)
project="e1-$(openssl rand -hex 10)"
export CAPYBARA_DEVICE_ENGINE_GUARD_SCALE=0 CAPYBARA_SANDBOX_PROXY_SCALE=0
export CAPYBARA_DEPLOYMENT_ID=fixture CAPYBARA_SETUP_TOKEN=fixture CAPYBARA_DOCKER_GID=991
export CAPYBARA_S3_ACCESS_KEY=fixture CAPYBARA_S3_SECRET_KEY=fixture CAPYBARA_VERSION=fixture
CAPYBARA_EXTENSION_GUARD_DIGEST=$(printf '%064d' 0)
export CAPYBARA_EXTENSION_GUARD_DIGEST
export CAPYBARA_EXTENSION_RUNTIME_IMAGE_ID="sha256:$CAPYBARA_EXTENSION_GUARD_DIGEST"
POSTGRES_PASSWORD=$(openssl rand -hex 20)
export POSTGRES_PASSWORD
cat > "$tmp/test.yaml" <<'YAML'
services:
  postgres:
    image: postgres:17
    restart: "no"
    network_mode: none
  device-engine-guard-volumes:
    image: debian:13-slim
YAML
cat > "$tmp/consumer.yaml" <<'YAML'
services:
  stage-consumer:
    image: debian:13-slim
    network_mode: none
    user: "10001:10001"
    depends_on:
      device-engine-guard-volumes:
        condition: service_completed_successfully
    volumes:
      - type: volume
        source: extension-state
        target: /srv/ext/stage
        volume:
          nocopy: true
          subpath: stage
    entrypoint: ["/bin/sh", "-ec", "test ! -e /srv/ext/binds && touch /srv/ext/stage/fixture"]
YAML
base=(docker compose --env-file /dev/null -p "$project" -f compose.yaml)
old() { "${base[@]}" -f "$tmp/test.yaml" "$@"; }
shared() { "${base[@]}" -f compose.extension-runsc.yaml -f "$tmp/test.yaml" -f "$tmp/consumer.yaml" --profile extension-isolation "$@"; }
cleanup() {
  shared down -v >/dev/null
  rm -rf "$tmp"
}
trap cleanup EXIT
psql_local() {
  shared exec -T postgres sh -ec '
    unset PGPASSWORD
    export PGPASSFILE=/dev/null
    if [ "$1" = scram ]; then
      export PGPASSWORD="$POSTGRES_PASSWORD" PGREQUIREAUTH=scram-sha-256
    fi
    exec psql -Xw -h /var/run/postgresql -U capybara -d capybara -Atc "select 1"
  ' sh "$1"
}
check_auth() {
  shared up -d --no-deps --pull never --wait --wait-timeout 60 postgres
  if psql_local anonymous >/dev/null 2>&1; then
    echo "Passwordless superuser login succeeded" >&2
    return 1
  fi
  test "$(psql_local scram)" = 1
}
case ${1:-all} in
  all|stage)
    shared config --format json | jq -e '
      .services as $s |
      $s["device-engine-guard"].deploy.replicas == 0 and
      $s["sandbox-proxy"].deploy.replicas == 0 and
      $s["device-engine-guard-volumes"].deploy.replicas == 1 and
      all(["api","worker","gateway","extension-engine-guard"][];
        $s[.].depends_on["device-engine-guard-volumes"].condition == "service_completed_successfully")
    ' >/dev/null
    shared up -d --pull never stage-consumer
    shared wait stage-consumer
    shared run --rm --no-deps --pull never --entrypoint /bin/sh device-engine-guard-volumes -ec '
      test "$(stat -c %u:%g /srv/ext/stage/fixture)" = 10001:10001
      test "$(stat -c %u:%g:%a /srv/ext)" = 10002:10002:755
      test "$(stat -c %u:%g:%a /srv/ext/binds)" = 10002:10002:755
      test "$(stat -c %u:%g:%a /srv/ext/stage)" = 10002:10001:2770
      test "$(stat -c %u:%g:%a /run/capybara-engine-probe)" = 10002:10006:2750
    '
    ;;
  auth) ;;
  *) exit 2 ;;
esac
if [[ ${1:-all} != stage ]]; then
  check_auth
  shared down -v
  # Prove the pre-existing volume allows local trust, then restart the same PGDATA.
  old up -d --no-deps --pull never --wait --wait-timeout 60 postgres
  test "$(psql_local anonymous)" = 1
  old down
  check_auth
fi
