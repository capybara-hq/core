#!/usr/bin/env bash
# Smoke test for docker/compose.yaml, run from scratch with locally built images:
#   1. first `up` without an admin password file, on the Compose default: split database roles
#      with row level security enforced. db-roles creates the logins and closes the bundled
#      maintenance database to PUBLIC; init migrates as the schema owner and unsets the owner URL
#      before bootstrap (downloads the plugins bootstrap.json pins from npm and installs them,
#      once), reconciles every extension login (ready), but creates no admin (web setup hint); the
#      serving roles connect as capybara_runtime; the setup wizard is open and requires
#      CAPYBARA_SETUP_TOKEN (refused without it, works with it), every service becomes healthy,
#      two worker replicas (--scale worker=2);
#   2. `up` again with the password file: init creates the super admin (bootstrap is already
#      done and does nothing); log in through web;
#   3. model-fake imported from a local tgz through the web API (upload, review, confirm) gets
#      its database login ready from the worker with no manual step and no init rerun; nothing
#      loads it before confirmation. Both workers serve it isolated on an isolation host or
#      in process with server approval on an unconfigured host. The shipped bootstrap
#      provider openai-compatible completes conversation turns against a local echo service;
#   4. the upgrade order (`run --rm init`, then `up -d`): a failing one-off init exits with its
#      code and leaves api running untouched, a passing one skips the done bootstrap; then a third
#      `up`: init exits 0 again, bootstrap still ran only once, and there is still exactly
#      one super admin;
#   5. object storage on the web origin (the bootstrap plugin object-store-s3): an attachment's
#      presigned upload and download go through web's proxy (the client uses another Host than the
#      signed one, like behind a front proxy);
#   6. networks: web reaches only api, the gateway (device connections) and the S3 gateway; the
#      default sandbox-proxy publishes no port, only the kernel roles (api, worker, gateway) reach
#      it, and it reaches device-engine-guard (the only holder of docker.sock) on its Unix socket;
#   7. PostgreSQL 14 on fresh volumes: db-roles fails with a clear error, so init and api never
#      start;
#   8. a fresh isolation host (the isolation-host overlay's settings, no Engine): init reviews
#      and preseeds the isolation profile, readies every login and imports skills-core with no
#      Engine or supervisor (with SMOKE_ISOLATION_ENV too: its own project, host values and env
#      file, none of the runner's isolation settings);
#   and db-roles reruns on every `up` (2, 4) leave the effect relay's grants on extension schemas,
#   for an enabled and a disabled extension;
#   and the bootstrap review preseed (plan task 1.3f): the first up applies the release's preseed
#   (docker/bootstrap-preseed.json) with no approval step, and a stale preseed grants nothing,
#   leaves init passing (the batch is already granted, so the start gate stays clear) and makes the
#   start log the approve command.
# Written for bash 3.2 (macOS) too. Needs Docker, node and curl (also openssl for isolation) on the host, and
# pnpm with dependencies installed unless MODEL_FAKE_TGZ is given; init needs the npm registry.
#
# Usage: docker/test/compose-smoke.sh
#   ISOLATION_CONFIG_ONLY=1   validate the Compose model and the read-only HAProxy container
#   SKIP_BUILD=1              reuse existing capybara-{api,worker,gateway,web}:<tag> images
#   SMOKE_IMAGE_TAG=<tag>     the local image tag (default test)
#   MODEL_FAKE_TGZ=<path>     use this model-fake package (e.g. from the pack-plugins CI job)
#                             instead of packing it with pnpm
#   SMOKE_ISOLATION_ENV=<file> run every kernel role on the isolated extension tier: the file sets
#                             the isolation overlays' CAPYBARA_EXTENSION_* host values (a dedicated
#                             Engine, its guard state directory with stage, the runtime image
#                             loaded on that Engine as capybara-extension-runtime:<tag>, and a
#                             host directory for the bundled postgres socket, as the docker job's
#                             .github/actions/isolated-engine prepares them); the stack then loads
#                             compose.extension-isolation.yaml, docker/isolation-host's
#                             compose.isolation-host.yaml and compose.isolation-postgres.yaml and
#                             docker/test/compose-isolation.yaml, and init preseeds the isolation
#                             profile (reviews.available)
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
# Versions the bootstrap manifest pins (init installs exactly these).
pin() { node -p "require(process.argv[1]).plugins.find((p) => p.name === process.argv[2]).version" "$ROOT/packages/kernel/bootstrap.json" "$1"; }
COMPOSE="$ROOT/docker/compose.yaml"
COMPOSE_BUILD="$ROOT/docker/compose.build.yaml"
MODEL_ARGS=()
unset SMOKE_TLS_DIR
PROJECT="capybara-smoke-$$"
PROJECT14="$PROJECT-pg14"
PROJECT_ISO="$PROJECT-iso"
TAG="${SMOKE_IMAGE_TAG:-test}"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/capybara-compose-smoke.XXXXXX")"
ENV_FILE="$TMP/.env"
PW_FILE="$TMP/admin_password"
PW="compose-smoke-password-123"
ADMIN="root"

ISOLATION_ENV="${SMOKE_ISOLATION_ENV:-}"
# The isolated tier's host values and overlays (SMOKE_ISOLATION_ENV) for every project whose kernel
# roles start. The values stay in an env file of their own: checks of the shipped model (dc_base)
# never see the runner's isolation settings.
ISO_ENV_FILE="$TMP/isolation.env"
ISO_ARGS=()
if [ -z "$ISOLATION_ENV" ]; then MODEL_ARGS=(-f "$ROOT/docker/test/compose-model.yaml"); fi
if [ -n "$ISOLATION_ENV" ]; then
  ISO_ARGS=(--env-file "$ISO_ENV_FILE" -f "$ROOT/docker/compose.extension-isolation.yaml"
    -f "$ROOT/docker/isolation-host/compose.isolation-host.yaml"
    -f "$ROOT/docker/isolation-host/compose.isolation-postgres.yaml"
    -f "$ROOT/docker/test/compose-isolation.yaml" --profile extension-isolation)
fi
# dc_base: the shipped model as it is (its config checks); dc: the running stack. The empty-array
# form keeps bash 3.2 under set -u.
dc_base() { docker compose -p "$PROJECT" --env-file "$ENV_FILE" -f "$COMPOSE" ${MODEL_ARGS[@]+"${MODEL_ARGS[@]}"} "$@"; }
dc() { dc_base ${ISO_ARGS[@]+"${ISO_ARGS[@]}"} "$@"; }
dc14() { docker compose -p "$PROJECT14" --env-file "$ENV_FILE" -f "$COMPOSE" -f "$TMP/pg14.yaml" "$@"; }
# A fresh isolation host's settings (docker/isolation-host/compose.isolation-host.yaml) without the
# Engine overlay: the review binds the configured profile, never the supervisor's readiness.
dc_iso() {
  docker compose -p "$PROJECT_ISO" --env-file "$TMP/iso.env" -f "$COMPOSE" \
    -f "$ROOT/docker/isolation-host/compose.isolation-host.yaml" "$@"
}

# The overlay's networks of the read-only Engine proxy run (the base file's `down` misses them).
drop_engine_networks() {
  docker network rm "${PROJECT}_extension-engine" "${PROJECT}_extension-engine-backend" \
    >/dev/null 2>&1 || true
  # and the overlay's probe volume, which the proxy's one-off run creates
  docker volume rm "${PROJECT}_device-engine-probe" >/dev/null 2>&1 || true
}

# Check only this project's resources, including stopped containers. A failed
# inventory query must never count as an empty result.
model_project_empty() {
  local label="label=com.docker.compose.project=$PROJECT" ids
  ids="$(docker ps -aq --filter "$label")" || return 1
  [ -z "$ids" ] || return 1
  ids="$(docker volume ls -q --filter "$label")" || return 1
  [ -z "$ids" ] || return 1
  ids="$(docker network ls -q --filter "$label")" || return 1
  [ -z "$ids" ]
}

cleanup() {
  local code=$? cleanup_failed=0
  if [ "$code" -ne 0 ]; then
    echo "---- compose ps ----" >&2
    dc ps -a >&2 2>/dev/null || true
    echo "---- compose logs (tail) ----" >&2
    if [ -z "${SMOKE_TLS_DIR:-}" ]; then
      dc logs --no-color --tail 40 >&2 2>/dev/null || true
    else
      echo "TLS smoke: withholding role logs and review payloads" >&2
    fi
    dc14 logs --no-color --tail 20 db-roles init >&2 2>/dev/null || true
    [ -f "$TMP/iso.env" ] && dc_iso logs --no-color --tail 60 init api >&2 2>/dev/null || true
  fi
  if ! dc down -v --remove-orphans >/dev/null 2>&1 && [ -n "${SMOKE_TLS_DIR:-}" ]; then
    # Even a malformed TLS overlay must not strand the stack. Retain isolation
    # settings and remove the test model as an orphan of the original project.
    ( MODEL_ARGS=(); dc down -v --remove-orphans ) >/dev/null 2>&1 || cleanup_failed=1
  fi
  dc14 down -v --remove-orphans >/dev/null 2>&1 || true
  [ -f "$TMP/iso.env" ] && { dc_iso down -v --remove-orphans >/dev/null 2>&1 || true; }
  drop_engine_networks
  if [ -n "${SMOKE_TLS_DIR:-}" ] && ! model_project_empty 2>/dev/null; then
    cleanup_failed=1
  fi
  rm -rf "$TMP" || cleanup_failed=1
  if [ "$cleanup_failed" -ne 0 ]; then
    echo "FAIL: smoke cleanup incomplete or inventory unavailable" >&2
    if [ "$code" -eq 0 ]; then code=1; fi
  fi
  exit "$code"
}
trap cleanup EXIT

fail() {
  echo "FAIL: $*" >&2
  exit 1
}

[ -f "$COMPOSE" ] || fail "missing $COMPOSE"

hex() { head -c "$1" /dev/urandom | od -An -tx1 | tr -d ' \n'; }
SETUP_TOKEN="$(hex 16)"
S3_ACCESS_KEY="$(hex 12)"
S3_SECRET_KEY="$(hex 24)"
# A free host port for web: the public URL (and so the presigned URLs) must name it.
WEB_PORT="$(node -e 'const s = require("node:net").createServer().listen(0, "127.0.0.1", () => {
  console.log(s.address().port); s.close(); });')"
# Local images: no registry prefix, tag "test" (the tags docker/test/{kernel,web}-image.sh use).
# The database values are the quickstart's: compose builds every URL from them.
# The guard reads the caller secret from a file bind mount (it is read-only). World-readable
# here so uid 10003 reads it on any host; a deployment makes it 0400 and owned by 10003.
MASTER_KEY="$(head -c 32 /dev/urandom | base64)"
CALLER_SECRET="$(head -c 32 /dev/urandom | base64)"
CALLER_SECRET_FILE="$TMP/device_engine_caller_secret"
printf '%s' "$CALLER_SECRET" >"$CALLER_SECRET_FILE"
chmod 0444 "$CALLER_SECRET_FILE"
cat >"$ENV_FILE" <<EOF
CAPYBARA_IMAGE_PREFIX=
CAPYBARA_VERSION=$TAG
CAPYBARA_WEB_PORT=$WEB_PORT
CAPYBARA_PUBLIC_URL=http://localhost:$WEB_PORT
POSTGRES_PASSWORD=$(head -c 18 /dev/urandom | base64 | tr -d '/+=')
CAPYBARA_DB_OWNER_PASSWORD=$(hex 24)
CAPYBARA_DB_RUNTIME_PASSWORD=$(hex 24)
CAPYBARA_DB_PROVISIONER_PASSWORD=$(hex 24)
CAPYBARA_MASTER_KEY=$MASTER_KEY
CAPYBARA_S3_ACCESS_KEY=$S3_ACCESS_KEY
CAPYBARA_S3_SECRET_KEY=$S3_SECRET_KEY
CAPYBARA_INIT_ADMIN_LOGIN=$ADMIN
CAPYBARA_INIT_ADMIN_NAME=Root
CAPYBARA_SETUP_TOKEN=$SETUP_TOKEN
CAPYBARA_OFFICIAL_MARKETPLACE=false
CAPYBARA_DEPLOYMENT_ID=$(hex 16 | sed -E 's/^(.{8})(.{4}).(.{3}).(.{3})(.{12})$/\1-\2-4\3-a\4-\5/')
CAPYBARA_DEVICE_ENGINE_CALLER_SECRET=$CALLER_SECRET
CAPYBARA_DEVICE_ENGINE_CALLER_SECRET_FILE=$CALLER_SECRET_FILE
CAPYBARA_DOCKER_GID=$(stat -c %g /var/run/docker.sock 2>/dev/null || stat -L -f %g /var/run/docker.sock)
EOF
if [ -n "$ISOLATION_ENV" ]; then
  [ -f "$ISOLATION_ENV" ] || fail "SMOKE_ISOLATION_ENV=$ISOLATION_ENV does not exist"
  cat "$ISOLATION_ENV" >"$ISO_ENV_FILE"
  # Interpolated by compose.extension-isolation.yaml only: compose-isolation.yaml runs the guard
  # from the local tag instead of a registry digest
  echo "CAPYBARA_EXTENSION_GUARD_DIGEST=$(printf '%064d' 0)" >>"$ISO_ENV_FILE"
fi
printf '%s\n' "$PW" >"$PW_FILE"
printf 'services:\n  postgres:\n    image: postgres:14\n' >"$TMP/pg14.yaml"
echo "==> compose config: required setup token"
for state in missing empty; do
  grep -v '^CAPYBARA_SETUP_TOKEN=' "$ENV_FILE" >"$TMP/token.env"
  if [ "$state" = empty ]; then echo 'CAPYBARA_SETUP_TOKEN=' >>"$TMP/token.env"; fi
  if (unset CAPYBARA_SETUP_TOKEN; ENV_FILE="$TMP/token.env" dc_base config -q) 2>"$TMP/token.err"; then
    fail "compose accepted a $state setup token"
  fi
  grep -q CAPYBARA_SETUP_TOKEN "$TMP/token.err" || fail "compose did not name CAPYBARA_SETUP_TOKEN"
done
echo "==> compose config: published ports and networks"
CAPYBARA_DB__MIGRATION_URL=postgres://migration-probe@postgres/capybara \
  CAPYBARA_DB__PROVISIONER_URL=postgres://provisioner-probe@postgres/capybara \
  dc_base config --format json >"$TMP/config.json"
dc_base config --format json >"$TMP/config-default.json"
node -e '
const assert = require("node:assert/strict");
const read = (file) => JSON.parse(require("node:fs").readFileSync(file, "utf8")).services;
const services = read(process.argv[1]);
for (const [key, login, roles] of [
  ["CAPYBARA_DB__MIGRATION_URL", "migration-probe", ["api", "worker", "gateway", "web"]],
  // the worker reconciles extension logins too; api, gateway and web never get the URL
  ["CAPYBARA_DB__PROVISIONER_URL", "provisioner-probe", ["api", "gateway", "web"]],
]) {
  assert.equal(services.init.environment[key], `postgres://${login}@postgres/capybara`);
  for (const role of roles) {
    assert.equal(Object.hasOwn(services[role].environment ?? {}, key), false, `${role} receives ${key}`);
  }
}
assert.equal(services.worker.environment.CAPYBARA_DB__PROVISIONER_URL, "postgres://provisioner-probe@postgres/capybara");
// The default (no URL in .env): split roles and enforce for every kernel role, serving as
// capybara_runtime; the elevated URLs come from the quickstart passwords
const defaults = read(process.argv[2]);
const login = (url) => decodeURIComponent(new URL(url).username);
for (const role of ["init", "api", "worker", "gateway"]) {
  const env = defaults[role].environment;
  assert.equal(Object.hasOwn(env, "CAPYBARA_MASTER_KEY"), false, role);
  assert.equal(env.CAPYBARA_MASTER_KEY_FILE, "/run/secrets/master_key", role);
  assert.equal(Object.hasOwn(env, "CAPYBARA_SANDBOX__ENGINE_GUARD__CALLER_SECRET"), false, role);
  assert.equal(env.CAPYBARA_SANDBOX__ENGINE_GUARD__CALLER_SECRET_FILE,
    role === "init" ? undefined : "/run/secrets/kernel_caller_secret", role);
  assert.equal(Object.hasOwn(env, "CAPYBARA_AUTH__SETUP_TOKEN"), false, role);
  assert.equal(env.CAPYBARA_AUTH__SETUP_TOKEN_FILE, role === "api" ? "/run/secrets/setup_token" : undefined, role);
  for (const [field, secret] of [["ACCESS_KEY_ID", "s3_access_key"], ["SECRET_ACCESS_KEY", "s3_secret_key"]]) {
    const key = "CAPYBARA_EXTENSION_CONFIG__OBJECT_STORE_S3__" + field;
    assert.equal(Object.hasOwn(env, key), false, role);
    assert.equal(env[key + "_FILE"], "/run/secrets/" + secret, role);
    const mount = defaults[role].secrets.find((entry) => entry.source === secret);
    assert.equal(mount.uid, role === "init" ? "0" : "10001", role);
    assert.equal(mount.gid, role === "init" ? "0" : "10001", role);
    assert.equal(mount.mode === "0400" ? 0o400 : mount.mode, 0o400, role);
  }
  assert.equal(env.CAPYBARA_DB__RLS, "enforce", role);
  assert.equal(login(env.CAPYBARA_DB__URL), "capybara_runtime", role);
  // the bootstrap review preseed (plan task 1.3f) reaches init and every kernel role
  assert.match(env.CAPYBARA_BOOTSTRAP__APPROVED_REVIEWS, /^\["bootstrap:v1:[0-9a-f]{64}"/, role);
}
assert.equal(login(defaults.init.environment.CAPYBARA_DB__MIGRATION_URL), "capybara_owner");
for (const role of ["init", "worker"]) {
  assert.equal(login(defaults[role].environment.CAPYBARA_DB__PROVISIONER_URL), "capybara_provisioner", role);
}
// db-roles runs on every up (no profile), before init
assert.equal(defaults["db-roles"].profiles, undefined);
assert.equal(defaults.init.depends_on["db-roles"].condition, "service_completed_successfully");
' "$TMP/config.json" "$TMP/config-default.json"
# Only web publishes a port in the default deployment.
PUBLISHED="$(node -e '
const cfg = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
for (const [n, s] of Object.entries(cfg.services)) if ((s.ports ?? []).length > 0) console.log(n);
' "$TMP/config.json")"
[ "$PUBLISHED" = "web" ] || fail "services publishing ports: $(echo $PUBLISHED) (expected only web)"
# frontend holds exactly web and api, objectstore exactly web and the S3 gateway, devices exactly
# web and the kernel gateway; web is on nothing else.
NETS="$(node -e '
const cfg = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
const nets = (s) => Object.keys(s.networks ?? { default: null }).sort();
const on = (net) => Object.entries(cfg.services).filter(([, s]) => nets(s).includes(net)).map(([n]) => n).sort().join(" ");
const proxy = cfg.services["sandbox-proxy"];
const guard = cfg.services["device-engine-guard"];
if (!cfg.networks.sandbox.internal || nets(proxy).join(",") !== "sandbox") throw new Error("sandbox proxy network");
// sandbox-proxy reaches only the guard socket; the guard, on no network, alone holds docker.sock
if (proxy.volumes.length !== 1 || proxy.volumes[0].target !== "/run/capybara-device-engine-guard")
  throw new Error("sandbox proxy mounts something but the guard socket volume");
if (guard.network_mode !== "none" || (guard.ports ?? []).length !== 0) throw new Error("guard network");
if (!guard.volumes.some((v) => v.source === "/var/run/docker.sock" && v.target === "/var/run/docker.sock"))
  throw new Error("guard socket mount");
for (const [name, s] of Object.entries(cfg.services))
  if (name !== "device-engine-guard" && (s.volumes ?? []).some((v) => /docker\.sock$/.test(v.source ?? "")))
    throw new Error(`${name} mounts the Docker socket`);
for (const role of ["api", "worker", "gateway"]) {
  if (cfg.services[role].environment.CAPYBARA_SANDBOX__DOCKER_ENGINE__URL !== "http://sandbox-proxy:2375") {
    throw new Error(`missing the Docker route URL on ${role}`);
  }
  if (cfg.services[role].environment.CAPYBARA_EXTENSION_CONFIG__DEVICE_DOCKER__ENDPOINT !== "tcp://sandbox-proxy:2375") {
    throw new Error(`missing default Docker endpoint on ${role}`);
  }
  // device-docker defaults to runsc; the quickstart host has no gVisor, so compose sets runc
  if (cfg.services[role].environment.CAPYBARA_EXTENSION_CONFIG__DEVICE_DOCKER__RUNTIME !== "runc") {
    throw new Error(`device-docker runtime is not runc on ${role}`);
  }
}
console.log(`${on("frontend")} | ${on("objectstore")} | ${on("devices")} | ${nets(cfg.services.web).join(",")} | ${on("sandbox")}`);
' "$TMP/config.json")"
[ "$NETS" = "api web | seaweedfs-s3 web | gateway web | devices,frontend,objectstore | api gateway sandbox-proxy worker" ] || fail "networks: $NETS"
(
  export CAPYBARA_EXTENSION_ENGINE_SOCKET_GID=999
  export CAPYBARA_EXTENSION_RUNTIME_IMAGE_ID="sha256:$(printf '%064d' 0)"
  export CAPYBARA_EXTENSION_ENGINE_STATE_DIRECTORY=/opt/capybara/isolation
  export CAPYBARA_EXTENSION_ENGINE_SOCKET_DIR=/run/capybara-extension-docker/socket
  overlay="$ROOT/docker/compose.extension-isolation.yaml"
  if CAPYBARA_EXTENSION_GUARD_DIGEST= dc_base -f "$overlay" config --quiet 2>"$TMP/isolation-no-digest.log"; then
    fail "extension-isolation accepted an empty guard image digest"
  fi
  grep -q 'CAPYBARA_EXTENSION_GUARD_DIGEST' "$TMP/isolation-no-digest.log" ||
    fail "extension-isolation did not report the missing guard image digest"
  if CAPYBARA_EXTENSION_ENGINE_SOCKET_DIR= CAPYBARA_EXTENSION_ENGINE_SOCKET=/run/capybara-extension-docker/engine.sock \
    CAPYBARA_EXTENSION_GUARD_DIGEST="$(printf '%064d' 1)" dc_base -f "$overlay" config --quiet 2>"$TMP/isolation-no-socket-dir.log"; then
    fail "extension-isolation accepted a missing socket directory variable"
  fi
  grep -q 'CAPYBARA_EXTENSION_ENGINE_SOCKET_DIR' "$TMP/isolation-no-socket-dir.log" ||
    fail "extension-isolation did not report the missing socket directory variable"
  CAPYBARA_EXTENSION_GUARD_DIGEST="$(printf '%064d' 1)" \
    dc_base -f "$overlay" --profile extension-isolation config --format json >"$TMP/isolation-config.json"
  echo "==> validate the read-only extension Engine proxy with $(docker compose version --short)"
  # A config-only render never creates the container or checks whether Compose can mount its config.
  CAPYBARA_EXTENSION_GUARD_DIGEST="$(printf '%064d' 1)" \
    dc_base -f "$overlay" --profile extension-isolation run --rm -T --no-deps \
      -e EXTENSION_ENGINE_GUARD=127.0.0.1:2376 --entrypoint haproxy extension-engine-proxy \
      -c -f /usr/local/etc/haproxy/haproxy.cfg
)
# That run created the overlay's networks and probe volume, which no `down` below knows: remove
# them now (Docker has a limited number of address pools).
drop_engine_networks
# The guard is on an isolated backend network. Only it receives the extension Engine socket.
node -e '
const assert = require("node:assert/strict");
const { services } = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
const on = (network) => Object.entries(services)
  .filter(([, service]) => Object.hasOwn(service.networks ?? {}, network))
  .map(([name]) => name).sort();
assert.deepEqual(on("extension-engine"), ["api", "extension-engine-proxy", "gateway", "worker"]);
assert.deepEqual(on("extension-engine-backend"), ["extension-engine-guard", "extension-engine-proxy"]);
assert.match(services["extension-engine-guard"].image, new RegExp(`capybara-extension-runtime:${process.argv[2]}@sha256:[a-f0-9]{64}$`));
for (const name of ["extension-engine-guard", "extension-engine-proxy"]) {
  assert.equal((services[name].ports ?? []).length, 0, name);
  assert.equal(services[name].read_only, true, name);
  assert.deepEqual(services[name].cap_drop, ["ALL"], name);
}
const guard = services["extension-engine-guard"];
assert.equal(guard.user, "10002:10002");
assert.deepEqual(guard.cap_add ?? [], []);
assert.ok(guard.group_add.includes("999"));
for (const role of ["api", "worker", "gateway"]) {
  const { volumes } = services[role];
  const stage = volumes.find(({ target }) => target === "/opt/capybara/isolation/stage");
  assert.equal(stage.source, stage.target, role);
  // Compose 2.x JSON config omits default-false bind.create_host_path (Go omitempty); Compose 5.x
  // preserves false. Verify the rendered config never enables it and check the source YAML below.
  assert.notEqual(stage.bind?.create_host_path, true, role);
}
for (const [name, service] of Object.entries(services)) {
  const volumes = service.volumes ?? [];
  const socketDirMount = volumes.find(({ target }) => target === "/run/extension-engine");
  const singleFileMount = volumes.some(({ target }) => target === "/run/extension-engine/engine.sock");
  const mountsSocketSource = volumes.some(
    ({ source }) => source === "/run/capybara-extension-docker/socket",
  );
  assert.equal(singleFileMount, false, name);
  assert.equal(Boolean(socketDirMount), name === "extension-engine-guard", name);
  assert.equal(mountsSocketSource, name === "extension-engine-guard", name);
  if (socketDirMount) {
    assert.equal(socketDirMount.source, "/run/capybara-extension-docker/socket", name);
    assert.equal(socketDirMount.read_only, true, name);
    assert.notEqual(socketDirMount.bind?.create_host_path, true, name);
  }
}
const sourceYaml = require("node:fs").readFileSync(process.argv[3], "utf8");
assert.match(
  sourceYaml,
  /target:\s*\/run\/extension-engine[\s\S]*?read_only:\s*true[\s\S]*?create_host_path:\s*false/,
  "compose.extension-isolation.yaml must declare create_host_path: false on /run/extension-engine",
);
' "$TMP/isolation-config.json" "$TAG" "$ROOT/docker/compose.extension-isolation.yaml"


# A quickstart .env without a login password fails loudly at db-roles, before anything connects
# (not in interpolation, so an override that sets whole URLs needs no password variables)
code=0
missing_out="$(dc_base run --rm --no-deps -T -e CAPYBARA_DB_RUNTIME_PASSWORD= db-roles 2>&1)" || code=$?
[ "$code" = "1" ] && grep -qF "db-roles: set CAPYBARA_DB_RUNTIME_PASSWORD in .env" <<<"$missing_out" \
  || fail "db-roles did not refuse a missing password ($code): $missing_out"

if [ "${ISOLATION_CONFIG_ONLY:-}" = "1" ]; then
  echo "==> validate the base sandbox proxy's configuration (docker/sandbox-proxy/haproxy.cfg)"
  dc_base run --rm -T --no-deps --entrypoint haproxy sandbox-proxy -c -f /usr/local/etc/haproxy/haproxy.cfg
  exit 0
fi

if [ "${SKIP_BUILD:-}" != "1" ]; then
  echo "==> building the images (compose.build.yaml)"
  dc_base -f "$COMPOSE_BUILD" build api worker gateway web
fi

# init refuses a URL with an empty password (what Compose builds from a missing password
# variable) before anything connects, naming the variable
code=0
missing_out="$(dc run --rm --no-deps -T \
  -e CAPYBARA_DB__MIGRATION_URL=postgres://capybara_owner:@postgres:5432/capybara init 2>&1)" || code=$?
[ "$code" = "1" ] && grep -qF "init: set CAPYBARA_DB_OWNER_PASSWORD in .env" <<<"$missing_out" \
  || fail "init did not refuse an empty password ($code): $missing_out"

# wait_healthy SERVICE...: waits until every container of each SERVICE is healthy.
wait_healthy() {
  local svc ids id st ok
  for svc in "$@"; do
    ok=""
    for _ in $(seq 1 120); do
      ids="$(dc ps -q "$svc")"
      ok=1
      [ -n "$ids" ] || ok=""
      for id in $ids; do
        st="$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$id")"
        [ "$st" = "healthy" ] || ok=""
      done
      [ -n "$ok" ] && break
      sleep 1
    done
    [ -n "$ok" ] || fail "$svc did not become healthy"
  done
}

psql_q() { dc exec -T postgres psql -U capybara -d capybara -tAc "$1" | tr -d '[:space:]'; }
admin_count() {
  psql_q "SELECT count(*) FROM capybara.accounts WHERE is_super_admin AND status = 'active'"
}
init_exit() { docker inspect -f '{{.State.ExitCode}}' "$(dc ps -a -q init)"; }
db_roles_exit() { docker inspect -f '{{.State.ExitCode}}' "$(dc ps -a -q db-roles)"; }
# split_roles WHAT COMPOSE: the database of COMPOSE (dc) runs split roles: every extension login
# desired active is ready (at least one), the bundled postgres database is closed to PUBLIC.
split_roles() {
  local q="$2 exec -T postgres psql -U capybara -d capybara -tAc"
  [ "$($q "SELECT count(*) FROM capybara.extension_db_logins WHERE desired = 'active' AND state <> 'ready'" | tr -d '[:space:]')" = "0" ] \
    || fail "$1: extension logins not ready: $($q "SELECT string_agg(name || ' ' || state || ' ' || coalesce(error_code, ''), ', ') FROM capybara.extension_db_logins WHERE desired = 'active' AND state <> 'ready'")"
  [ "$($q "SELECT count(*) > 0 FROM capybara.extension_db_logins WHERE desired = 'active'" | tr -d '[:space:]')" = "t" ] \
    || fail "$1: no extension login desired active"
  [ "$($q "SELECT count(*) FROM pg_database d, aclexplode(coalesce(d.datacl, acldefault('d', d.datdba))) a WHERE d.datallowconn AND NOT d.datistemplate AND a.grantee = 0 AND a.privilege_type = 'CONNECT'" | tr -d '[:space:]')" = "0" ] \
    || fail "$1: a database still admits PUBLIC"
}
# relay_kept SCHEMA COMPOSE: the effect relay (capybara_runtime) may use SCHEMA and claim, settle
# and park rows of its handoff table, and has nothing else in it.
relay_kept() {
  local h="$1._capybara_effect_handoff"
  [ "$($2 exec -T postgres psql -U capybara -d capybara -tAc "SELECT has_schema_privilege('capybara_runtime', '$1', 'USAGE') AND NOT has_schema_privilege('capybara_runtime', '$1', 'CREATE') AND has_table_privilege('capybara_runtime', '$h', 'SELECT,DELETE') AND has_column_privilege('capybara_runtime', '$h', 'attempts', 'UPDATE') AND NOT has_table_privilege('capybara_runtime', '$h', 'INSERT')" | tr -d '[:space:]')" = "t" ]
}
# init_log_has TEXT: init's log contains TEXT. Read into a variable first: with pipefail, `dc logs |
# grep -q` fails when grep exits on an early match and dc logs gets SIGPIPE.
init_log_has() {
  local log
  log="$(dc logs --no-color init)"
  grep -qF -- "$1" <<<"$log"
}
# bootstrap_once: the bootstrap step completed exactly once, with one required bootstrap install
# (object-store-s3) and the builtin skills-core.
bootstrap_once() {
  [ "$(psql_q "SELECT count(*) FROM capybara.bootstrap_runs")" = "1" ] \
    || fail "expected one bootstrap run, got $(psql_q "SELECT count(*) FROM capybara.bootstrap_runs")"
  [ "$(psql_q "SELECT count(*) FROM capybara.audit_events WHERE action = 'bootstrap.completed'")" = "1" ] \
    || fail "expected one bootstrap.completed audit"
  [ "$(psql_q "SELECT string_agg(name, ',' ORDER BY name) FROM capybara.extension_installs WHERE source = 'bootstrap' AND required AND desired_state = 'enabled'")" = "object-store-s3" ] \
    || fail "the bootstrap plugins are not installed as required and enabled"
  # The builtin skills-core: imported by init's second pass, into the object store init waits for
  [ "$(psql_q "SELECT count(*) FROM capybara.catalog_items WHERE name = 'skills-core' AND builtin AND scope = 'all' AND deleted_at IS NULL")" = "1" ] \
    || fail "skills-core is not a builtin catalog item"
}

echo "==> first up, no admin password file (db-roles, then init migrates as the owner and bootstraps after unsetting its URL)"
first_status=0
dc up -d --scale worker=2 || first_status=$?
# Use only daemon timings. Application phase durations are unavailable here.
node "$ROOT/docker/test/compose-first-health.mjs" "$PROJECT" 2>/dev/null || echo "first up health unavailable" >&2 || true
if [ "$first_status" -ne 0 ]; then exit "$first_status"; fi
wait_healthy postgres valkey seaweedfs api worker gateway web
[ "$(db_roles_exit)" = "0" ] || fail "db-roles exited with $(db_roles_exit)"
[ "$(init_exit)" = "0" ] || fail "init exited with $(init_exit)"
# Include the stopped init and every scaled worker. Never print inspect data on failure.
for role in api worker gateway web init; do
  ids="$(dc ps -a -q "$role")"
  [ -n "$ids" ] || fail "missing $role for secret inspection"
  while read -r id; do
    metadata="$(docker inspect "$id")"
    if [[ "$metadata" == *"$MASTER_KEY"* || "$metadata" == *"$CALLER_SECRET"* || "$metadata" == *"$SETUP_TOKEN"* ||
          "$metadata" == *"$S3_ACCESS_KEY"* || "$metadata" == *"$S3_SECRET_KEY"* ]]; then
      fail "$role exposes a kernel secret in docker inspect"
    fi
  done <<<"$ids"
done
unset metadata
for secret in master_key kernel_caller_secret setup_token s3_access_key s3_secret_key; do
  [ "$(dc exec -T api stat -c '%a %u:%g' "/run/secrets/$secret")" = "400 10001:10001" ] \
    || fail "unexpected api permissions for $secret"
done
[ "$(dc run --rm --no-deps -T --entrypoint stat init -c '%a %u:%g' \
  /run/secrets/master_key /run/secrets/s3_access_key /run/secrets/s3_secret_key)" = \
  "$(printf '400 0:0\n400 0:0\n400 0:0')" ] || fail "unexpected init secret permissions"
split_roles "init" dc
init_log_has "Every active extension login is ready" || fail "init did not reconcile every extension login"
# The serving roles hold runtime sessions; init has exited, so nothing connects as the owner
[ "$(psql_q "SELECT count(*) FILTER (WHERE usename = 'capybara_runtime') > 0 AND count(*) FILTER (WHERE usename = 'capybara_owner') = 0 FROM pg_stat_activity WHERE datname = 'capybara'")" = "t" ] \
  || fail "the kernel roles do not serve as capybara_runtime"
relay_kept plugin_object_store_s3 dc || fail "the relay cannot read object-store-s3's effect handoff"
echo "    split roles, RLS enforced: every login ready, serving as capybara_runtime, postgres database closed"
init_log_has "web setup page" || fail "init did not print the web setup hint"
init_log_has "object-store-s3 $(pin object-store-s3): installed" || fail "init did not bootstrap object-store-s3"
# The CLI has no object store (it runs only isolated): init installs the required pins with the
# migration URL unset and leaves the builtin entries, whose files need storage, to the kernel
init_log_has "the required ones are, so the deployment can serve" \
  || fail "init did not install the required pins with the migration URL unset"
roles_log="$(dc logs --no-color api worker gateway)"
grep -qF '"msg":"bootstrap completed"' <<<"$roles_log" \
  || fail "no serving replica completed the bootstrap step"
[ "$(psql_q "SELECT tableowner FROM pg_tables WHERE schemaname = 'capybara' AND tablename = 'orgs'")" = "capybara_owner" ] \
  || fail "init did not migrate as the schema owner"
# "Ran once" is the DB count (bootstrap_once), not the log: init's log accumulates across restarts
bootstrap_once
echo "    init bootstrapped object-store-s3 (required, enabled)"
# The release's bootstrap review preseed (docker/bootstrap-preseed.json, the compose default of
# bootstrap.approvedReviews) matches this fresh deployment: init applied it, with no approval step.
# init has the isolation config with SMOKE_ISOLATION_ENV, so it reviews the isolation profile.
PRESEED_PROFILE=not_configured
[ -z "$ISOLATION_ENV" ] || PRESEED_PROFILE=available
QUICKSTART_HASH="$(node -p 'require(process.argv[1]).reviews[process.argv[2]]' "$ROOT/docker/bootstrap-preseed.json" "$PRESEED_PROFILE")"
init_log_has "the bootstrap batch $QUICKSTART_HASH (operator config)" \
  || fail "init did not apply the release's bootstrap preseed ($QUICKSTART_HASH)"
[ "$(psql_q "SELECT count(*) FROM capybara.extension_revision_grants WHERE source <> 'operator_config'")" = "0" ] \
  || fail "a bootstrap grant was made other than from the preseed"
# The preseed grants the batch for real (the pins declare a purpose for every permission, P1.3):
# init's bootstrap step applied it before its second pass (so `bootstrap approve` after it finds
# nothing left), every extension revision of the batch has a live grant from the preseed, and
# the start gate has nothing missing. Reviewed from api, whose environment has the preseed
# and none of init's one-shot database URLs.
[ "$(psql_q "SELECT count(*) FROM capybara.extension_revision_grants WHERE source = 'operator_config' AND state = 'approved'")" -gt 0 ] \
  || fail "init matched the preseed but granted nothing"
review_out="$(dc exec -T api node /app/bin/capybara.mjs bootstrap review 2>&1)" \
  || fail "capybara bootstrap review failed: $review_out"
grep -qF "Batch hash: $QUICKSTART_HASH" <<<"$review_out" || fail "the review hash is not the preseed: $review_out"
if grep -qE "Republish with purposes|: awaiting approval|grant was revoked or retired|cannot be approved|could not be read" <<<"$review_out"; then
  fail "the preseed left revisions without a grant: $review_out"
fi
approved="$(grep -cF "approved (a live grant of its own)" <<<"$review_out" || true)"
[ "$approved" -gt 0 ] || fail "the review shows no approved revision: $review_out"
[ "$(psql_q "SELECT count(*) FROM capybara.extension_revision_grants WHERE source = 'operator_config' AND state = 'approved'")" = "$approved" ] \
  || fail "expected $approved preseed grants, got $(psql_q "SELECT count(*) FROM capybara.extension_revision_grants WHERE source = 'operator_config' AND state = 'approved'")"
grep -qF "Start gate: every required revision has a grant." <<<"$review_out" \
  || fail "the start gate still misses a required revision: $review_out"
api_log="$(dc logs --no-color api)"
if grep -qF "missing required approval" <<<"$api_log"; then
  fail "the start logged a missing required approval after the preseed"
fi
echo "    init granted $approved revisions from the bootstrap preseed (operator config); the start gate is clear"
echo "    init applied the bootstrap preseed $QUICKSTART_HASH (operator config)"
[ "$(dc ps -q worker | grep -c .)" = "2" ] || fail "expected two worker containers"
[ "$(admin_count)" = "0" ] || fail "a super admin exists without a password file"

# 127.0.0.1, not the public URL's "localhost": the Host web sees differs from the signed one.
WEB="http://127.0.0.1:$WEB_PORT"
JAR="$TMP/cookies"
echo "    web on $WEB"
# A production build must not expose the visual tests' full-screen catalog.
probe_status="$(curl -sS -o /dev/null -w '%{http_code}' "$WEB/dev/ui/whole/page-test-probe")"
[ "$probe_status" = "404" ] || fail "full-screen test catalog returned $probe_status, expected 404"
# api METHOD PATH [JSON]: prints "<status> <body>" of a request through web (cookie jar, CSRF header).
api() {
  local out
  out="$(curl -sS -o "$TMP/body" -w '%{http_code}' -X "$1" -b "$JAR" -c "$JAR" \
    -H 'content-type: application/json' -H 'x-capybara-csrf: 1' \
    ${3:+--data "$3"} "$WEB$2")" || out=0
  echo "$out $(cat "$TMP/body" 2>/dev/null)"
}
# json_get FIELD_PATH: reads a dotted path from the JSON body of the last api call.
json_get() {
  node -e 'let v = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
for (const k of process.argv[2].split(".")) v = v?.[k];
if (v === undefined) process.exit(1); console.log(v);' "$TMP/body" "$1"
}
out="$(api GET /api/v1/setup)"
[ "${out%% *}" = "200" ] || fail "GET /api/v1/setup: $out"
echo "$out" | grep -q '"needsSetup":true' || fail "the setup wizard is not open: $out"
# The setup page requires CAPYBARA_SETUP_TOKEN (compose passes it to api): without it, or with a
# wrong one, setup is refused; with it, setup succeeds.
SETUP_BODY='"login":"webadmin","password":"web-setup-password-123","displayName":"Web Admin"'
out="$(api POST /api/v1/setup "{$SETUP_BODY}")"
[ "${out%% *}" = "403" ] && echo "$out" | grep -q 'setup.token_invalid' \
  || fail "setup without the token was not refused: $out"
out="$(api POST /api/v1/setup "{$SETUP_BODY,\"setupToken\":\"wrong\"}")"
[ "${out%% *}" = "403" ] || fail "setup with a wrong token was not refused: $out"
out="$(api POST /api/v1/setup "{$SETUP_BODY,\"setupToken\":\"$SETUP_TOKEN\"}")"
[ "${out%% *}" = "201" ] || fail "setup with the token: $out"
[ "$(admin_count)" = "1" ] || fail "setup with the token did not create the admin"
echo "    setup page: refused without the token (403), created the admin with it (201)"
# Reopen setup for the password-file step below: demote the web-created admin (test-only shortcut).
psql_q "UPDATE capybara.accounts SET is_super_admin = false WHERE display_name = 'Web Admin'" >/dev/null
[ "$(admin_count)" = "0" ] || fail "could not demote the web-created admin"

echo "==> up with the password file: init creates the super admin"
echo "CAPYBARA_INIT_ADMIN_PASSWORD_FILE=$PW_FILE" >>"$ENV_FILE"
# Compose doesn't recreate a container when only a secret's source file changes (documented in
# .env.example): recreate init, then a plain `up` (which runs init once more and skips).
dc up -d --force-recreate --no-deps init
dc up -d --scale worker=2
wait_healthy api worker gateway web
[ "$(init_exit)" = "0" ] || fail "init exited with $(init_exit)"
init_log_has "super admin created" || fail "init did not create the admin"
# init was recreated above, so this log is the new container's run only
init_log_has "Bootstrap already done" || fail "init did not skip the bootstrap step"
bootstrap_once
[ "$(admin_count)" = "1" ] || fail "expected one super admin, got $(admin_count)"
out="$(api POST /api/v1/auth/login "{\"login\":\"$ADMIN\",\"password\":\"$PW\"}")"
[ "${out%% *}" = "200" ] || fail "admin login through web: $out"
echo "    admin login through web: 200"

MODEL_TIER=in_process
[ "$PRESEED_PROFILE" != available ] || MODEL_TIER=isolated
echo "==> model-fake imported through the web: login ready without init rerun, both workers serve it ($MODEL_TIER)"
mkdir -p "$TMP/pkg"
if [ -n "${MODEL_FAKE_TGZ:-}" ]; then
  [ -f "$MODEL_FAKE_TGZ" ] || fail "MODEL_FAKE_TGZ=$MODEL_FAKE_TGZ does not exist"
  cp "$MODEL_FAKE_TGZ" "$TMP/pkg/model-fake.tgz"
else
  (cd "$ROOT" && INIT_CWD="$ROOT" pnpm -s pack-plugin plugins/model-fake --out "$TMP/pkg") >/dev/null
fi
TGZ="$(cd "$TMP/pkg" && ls ./*.tgz | head -1)"
[ -n "$TGZ" ] || fail "no model-fake tgz"
chmod a+r "$TMP/pkg/$TGZ"
WORKERS_BEFORE="$(dc ps -q worker | sort | tr '\n' ' ')"
INIT_RUN="$(docker inspect -f '{{.State.StartedAt}}' "$(dc ps -a -q init)")"
# As the super admin on the import page: upload the package, then confirm its review (which
# approves the extension, installs and enables it). No CLI, no password file, no init.
st="$(curl -sS -o "$TMP/body" -w '%{http_code}' -X POST -b "$JAR" -c "$JAR" \
  -H 'content-type: application/octet-stream' -H 'x-capybara-csrf: 1' \
  --data-binary "@$TMP/pkg/${TGZ#./}" "$WEB/api/v1/admin/catalog/import/file")" || st=0
[ "$st" = "200" ] || fail "upload model-fake through web: $st $(cat "$TMP/body")"
STAGING="$(json_get stagingId)"
# Nothing loads it before the review is confirmed (no grant: no replica serves it)
[ "$(psql_q "SELECT count(*) FROM capybara.extension_replica_status WHERE plugin = 'model-fake' AND state = 'loaded'")" = "0" ] \
  || fail "model-fake loaded before its review was confirmed"
CONFIRM_BODY="$(node -e '
const { review } = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
const revision = review.extension.revision;
const expected = process.argv[2] === "isolated" ? [] : ["server"];
require("node:assert/strict").deepEqual(revision.acknowledge, expected);
console.log(JSON.stringify({
  reviewHash: review.reviewHash,
  fullAccessAcknowledgement: { reviewHash: revision.hash, realms: revision.acknowledge },
}));
' "$TMP/body" "$MODEL_TIER")"
out="$(api POST "/api/v1/admin/catalog/imports/$STAGING/confirm" "$CONFIRM_BODY")"
[ "${out%% *}" = "201" ] || fail "confirm the model-fake import: $out"
# The approval owed the reconcile of its database login; the worker provisions it
st=""
for _ in $(seq 1 90); do
  st="$(psql_q "SELECT state FROM capybara.extension_db_logins WHERE name = 'model-fake' AND desired = 'active'")"
  [ "$st" = "ready" ] && break
  sleep 1
done
[ "$st" = "ready" ] || fail "the database login of model-fake is not ready ($st)"
[ "$(psql_q "SELECT pg_get_userbyid(nspowner) LIKE 'cap\_ext\_%' FROM pg_namespace WHERE nspname = 'plugin_model_fake'")" = "t" ] \
  || fail "plugin_model_fake does not belong to the extension's own login"
relay_kept plugin_model_fake dc || fail "the relay cannot read model-fake's effect handoff"
[ "$(docker inspect -f '{{.State.StartedAt}}' "$(dc ps -a -q init)")" = "$INIT_RUN" ] || fail "init ran again"
echo "    model-fake imported from the web: its own login ready, provisioned by the worker (no init rerun)"
[ "$(dc ps -q worker | sort | tr '\n' ' ')" = "$WORKERS_BEFORE" ] || fail "worker containers changed"
# Catalog 18 isolates model-fake. Only host.no-isolation requires server approval.
# Check each serving replica's actual placement recorded after convergence.
for id in $WORKERS_BEFORE; do
  host="$(docker inspect -f '{{.Config.Hostname}}' "$id")"
  ok=""
  for _ in $(seq 1 90); do
    st="$(psql_q "SELECT p.value->>'placement'
      FROM capybara.extension_replica_status s
      JOIN capybara.extension_replica_isolation i USING (replica_id)
      CROSS JOIN LATERAL jsonb_array_elements(i.placement) p
      WHERE s.plugin = 'model-fake' AND s.state = 'loaded' AND s.serving_sha256 IS NOT NULL
        AND s.replica_id LIKE '$host-%' AND p.value->>'plugin' = s.plugin
      ORDER BY s.heartbeat_at DESC LIMIT 1")"
    [ "$st" = "$MODEL_TIER" ] && ok=1 && break
    sleep 1
  done
  [ -n "$ok" ] || fail "worker $host does not serve model-fake as $MODEL_TIER (observed: ${st:-unavailable})"
  echo "    worker $host: model-fake served as $MODEL_TIER"
done

echo "==> conversations through the shipped openai-compatible bootstrap pin"
out="$(api POST /api/v1/orgs '{"name":"Smoke"}')"
[ "${out%% *}" = "201" ] || fail "create org: $out"
ORG="$(json_get org.id)"
BASE="/api/v1/orgs/$ORG"
enable_model() {
  # Switch the optional bootstrap item on through its catalog route.
  MODEL_ITEM="$(psql_q "SELECT id FROM capybara.catalog_items WHERE name = 'openai-compatible' AND owner_org_id IS NULL AND deleted_at IS NULL")"
  [ -n "$MODEL_ITEM" ] || fail "the bootstrap catalog item openai-compatible is missing"
  out="$(api PUT "$BASE/catalog/$MODEL_ITEM/switch" '{"enabled":true}')"
  [ "${out%% *}" = "200" ] || fail "enable openai-compatible in the org"
  out="$(api POST "$BASE/agents" '{"definition":{"name":"Echo","instructions":"Echo.","model":{"provider":"openai-compatible","model":"smoke/echo"}},"visibility":"private"}')"
  [ "${out%% *}" = "201" ] || fail "create agent"
  AGENT="$(json_get agent.id)"
}
model_turns() {
  # Several conversations so both worker replicas are likely to run a turn.
  for n in 1 2 3 4; do
    if [ -n "$ISOLATION_ENV" ]; then model_guard "$((n-1))"; fi
    out="$(api POST "$BASE/conversations" "{\"agentId\":\"$AGENT\"}")"
    [ "${out%% *}" = "201" ] || fail "create conversation"
    CONV="$(json_get conversation.id)"
    if [ -n "$ISOLATION_ENV" ]; then model_manual_title "$CONV"; fi
    out="$(api POST "$BASE/conversations/$CONV/messages" "{\"text\":\"echo:hello compose $n\"}")"
    [ "${out%% *}" = "202" ] || fail "send message"
    ok=""
    for _ in $(seq 1 60); do
      out="$(api GET "$BASE/conversations/$CONV/events?after=0")"
      [ "${out%% *}" = 200 ] || fail "turn $n events unavailable"
      if grep -q '"run_finished"' "$TMP/body"; then ok=1; break; fi
      if grep -q '"run_failed"' "$TMP/body"; then
        if [ -n "$ISOLATION_ENV" ]; then model_failure; fi
        fail "turn $n failed"
      fi
      sleep 1
    done
    [ -n "$ok" ] || fail "turn $n did not finish"
    grep -q '"assistant_message"' "$TMP/body" || fail "turn $n: no assistant message"
    grep -q "Smoke reply $n" "$TMP/body" || fail "turn $n: the reply is not the echo"
    if [ -n "$ISOLATION_ENV" ]; then model_guard "$n"; fi
  done
  echo "    4 turns finished with the echoed reply"
}
if [ -z "$ISOLATION_ENV" ]; then
  enable_model
  model_turns
fi

echo "==> object storage on the web origin: file upload, finalize, download through web"
CONTENT="compose smoke object $$"
SHA="$(node -e 'console.log(require("node:crypto").createHash("sha256").update(process.argv[1]).digest("hex"))' "$CONTENT")"
out="$(api POST "$BASE/files" "{\"name\":\"smoke.txt\",\"contentType\":\"text/plain\",\"size\":${#CONTENT},\"sha256\":\"$SHA\",\"purpose\":\"library\"}")"
[ "${out%% *}" = "201" ] || [ "${out%% *}" = "200" ] || fail "create file: $out"
ATT="$(json_get file.id)"
# As a browser: the presigned URL is on the public origin (http://localhost:<port>/capybara/...).
# Send it to 127.0.0.1 instead, as if a front proxy rewrote the Host: web signs nothing, it only
# forwards with the public host, so the signature still verifies.
node -e '
const u = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).upload;
const pub = new URL(u.url);
if (pub.origin !== process.argv[3]) { console.error(`presigned origin ${pub.origin}`); process.exit(1); }
const url = process.argv[2] + pub.pathname + pub.search;
const body = new Blob([process.argv[4]], { type: "text/plain" });
let init;
if (u.method === "POST") {
  const form = new FormData();
  for (const [k, v] of Object.entries(u.fields ?? {})) form.append(k, v);
  form.append("file", body, "smoke.txt");
  init = { method: "POST", headers: u.headers, body: form };
} else {
  init = { method: "PUT", headers: u.headers, body };
}
fetch(url, init).then(async (r) => {
  if (!r.ok) { console.error(r.status, await r.text()); process.exit(1); }
}, (e) => { console.error(String(e)); process.exit(1); });' "$TMP/body" "$WEB" "http://localhost:$WEB_PORT" "$CONTENT" \
  || fail "presigned upload through web failed"
out="$(api POST "$BASE/files/$ATT/finalize" '{}')"
[ "${out%% *}" = "200" ] || fail "finalize file: $out"
LOCATION="$(curl -sS -o /dev/null -w '%{redirect_url}' -b "$JAR" "$WEB$BASE/files/$ATT/download")"
case "$LOCATION" in
  "http://localhost:$WEB_PORT/capybara/"*) ;;
  *) fail "file download redirects to $LOCATION, not the web origin's /capybara/" ;;
esac
GOT="$(curl -sS -D "$TMP/dl-headers" --fail "$WEB${LOCATION#http://localhost:$WEB_PORT}")" \
  || fail "presigned download through web failed"
[ "$GOT" = "$CONTENT" ] || fail "downloaded \"$GOT\", expected \"$CONTENT\""
grep -qi '^x-content-type-options: nosniff' "$TMP/dl-headers" || fail "download lacks nosniff"
grep -qi '^content-security-policy: sandbox' "$TMP/dl-headers" || fail "download lacks CSP sandbox"
st="$(curl -sS -o /dev/null -w '%{http_code}' -X PUT --data x "$WEB/capybara/kernel/x")"
[ "$st" = "405" ] || fail "PUT through the object-store proxy: $st (expected 405)"
echo "    presigned upload and download through web (other Host than signed); PUT 405; nosniff, CSP"

echo "==> upgrade order: one-off init first; a failing one leaves the serving containers alone"
api_id="$(dc ps -q api)"
api_started="$(docker inspect -f '{{.State.StartedAt}}' "$api_id")"
code=0
dc run --rm -T --entrypoint /bin/sh init -c 'exit 3' >/dev/null 2>&1 || code=$?
[ "$code" = "3" ] || fail "a failing one-off init exited with $code (expected 3)"
[ "$(dc ps -q api)" = "$api_id" ] || fail "a failing one-off init replaced api"
[ "$(docker inspect -f '{{.State.StartedAt}}' "$api_id")" = "$api_started" ] \
  || fail "a failing one-off init restarted api"
wait_healthy api worker gateway web
run_log="$(dc run --rm -T init 2>&1)" || fail "the one-off init failed: $run_log"
grep -qF "Bootstrap already done" <<<"$run_log" || fail "the one-off init did not skip the bootstrap"
[ "$(dc ps -q api)" = "$api_id" ] || fail "the one-off init replaced api"
echo "    run --rm init exits with init's code and never touches api"

echo "==> a stale bootstrap preseed: init grants nothing and goes on; the start names the command"
STALE_PRESEED="[\"bootstrap:v1:$(printf '0%.0s' $(seq 64))\"]"
grants_before="$(psql_q "SELECT count(*) FROM capybara.extension_revision_grants")"
echo "CAPYBARA_BOOTSTRAP_APPROVED_REVIEWS=$STALE_PRESEED" >>"$ENV_FILE"
dc up -d --scale worker=2
wait_healthy api worker gateway web
[ "$(init_exit)" = "0" ] || fail "init failed on a stale preseed (the batch is already granted)"
init_log_has "the preseed is stale" || fail "init did not report the stale preseed"
init_log_has "matches the review ($QUICKSTART_HASH)" || fail "init did not name the current hash"
[ "$(psql_q "SELECT count(*) FROM capybara.extension_revision_grants")" = "$grants_before" ] \
  || fail "a stale preseed granted something"
api_log="$(dc logs --no-color api)"
grep -qF "the preseed is stale" <<<"$api_log" || fail "the start did not warn about the stale preseed"
grep -qF "capybara bootstrap approve --review-hash $QUICKSTART_HASH" <<<"$api_log" \
  || fail "the start did not name the approve command"
# Back to the release's preseed for the rest
grep -v '^CAPYBARA_BOOTSTRAP_APPROVED_REVIEWS=' "$ENV_FILE" >"$ENV_FILE.tmp" && mv "$ENV_FILE.tmp" "$ENV_FILE"
echo "    stale preseed: nothing granted, init exits 0, the start names capybara bootstrap approve"

echo "==> third up with model-fake disabled: db-roles reruns and leaves the relay's grants"
# Disabled, its login is off and init's reconcile skips it: only db-roles leaving the grants keeps
# the effects it handed off relayable
dc run --rm --no-deps -T api extensions disable model-fake >/dev/null
st=""
for _ in $(seq 1 90); do
  st="$(psql_q "SELECT state FROM capybara.extension_db_logins WHERE name = 'model-fake' AND desired = 'disabled'")"
  [ "$st" = "disabled" ] && break
  sleep 1
done
[ "$st" = "disabled" ] || fail "the database login of model-fake was not disabled ($st)"
DB_ROLES_RUN="$(docker inspect -f '{{.State.StartedAt}}' "$(dc ps -a -q db-roles)")"
dc up -d --scale worker=2
wait_healthy api worker gateway web
[ "$(docker inspect -f '{{.State.StartedAt}}' "$(dc ps -a -q db-roles)")" != "$DB_ROLES_RUN" ] \
  || fail "the third up did not run db-roles again"
[ "$(db_roles_exit)" = "0" ] || fail "db-roles exited with $(db_roles_exit) on the third up"
[ "$(init_exit)" = "0" ] || fail "init exited with $(init_exit) on the third up"
init_log_has "already exists; skipped" || fail "init did not skip the admin"
split_roles "third up" dc
relay_kept plugin_model_fake dc || fail "a db-roles rerun took the relay's grants on the disabled model-fake"
relay_kept plugin_object_store_s3 dc || fail "a db-roles rerun took the relay's grants on object-store-s3"
# The log holds every run of this container; that bootstrap did not run again is the DB count
bootstrap_once
[ "$(admin_count)" = "1" ] || fail "expected one super admin after the third up, got $(admin_count)"
echo "    db-roles reran: relay grants kept for the enabled object-store-s3 and the disabled model-fake"

echo "==> networks: web reaches only api, the gateway and the S3 gateway; sandbox-proxy on the internal network only"
[ -n "$(dc ps -q sandbox-proxy)" ] || fail "sandbox-proxy did not start with the default services"
PORT_OUT="$(dc port sandbox-proxy 2375 2>/dev/null || true)"
echo "$PORT_OUT" | grep -q ':[0-9]' && fail "sandbox-proxy publishes 2375 at $PORT_OUT"
# tcp_probe SERVICE HOST PORT: "open" when SERVICE can open a TCP connection to HOST:PORT.
tcp_probe() {
  dc exec -T "$1" node -e '
const s = require("node:net").connect(Number(process.argv[2]), process.argv[1]);
const done = (r) => { console.log(r); s.destroy(); process.exit(0); };
s.once("connect", () => done("open")).once("error", () => done("closed"));
setTimeout(() => done("closed"), 5000);' "$2" "$3"
}
for target in postgres:5432 valkey:6379 seaweedfs:8888 seaweedfs:9333 seaweedfs:8080 \
  worker:8080; do
  [ "$(tcp_probe web "${target%%:*}" "${target##*:}")" = "closed" ] || fail "web reaches $target"
done
[ "$(tcp_probe web api 8080)" = "open" ] || fail "web cannot reach api:8080"
# web forwards /device/connect upgrades to the gateway (CAPYBARA_WEB_GATEWAY_URL)
[ "$(tcp_probe web gateway 8080)" = "open" ] || fail "web cannot reach gateway:8080"
[ "$(tcp_probe web seaweedfs-s3 8333)" = "open" ] || fail "web cannot reach seaweedfs-s3:8333"
# The S3 gateway's Iceberg (8181) and Lance (9101) servers are off (gRPC 18333 can't be disabled).
for p in 8181 9101; do
  [ "$(tcp_probe web seaweedfs-s3 "$p")" = "closed" ] || fail "web reaches seaweedfs-s3:$p"
done
echo "    web reaches api and seaweedfs-s3 only (not postgres, valkey, the filer, worker, gateway)"
# probe SERVICE PATH: status of GET http://sandbox-proxy:2375PATH from SERVICE (0 = unreachable).
probe() {
  dc exec -T "$1" node -e '
fetch("http://sandbox-proxy:2375" + process.argv[1], { signal: AbortSignal.timeout(5000) })
  .then((r) => console.log(r.status), () => console.log(0));' "$2"
}
# The guard's challenge (answered by device-engine-guard itself, through the proxy and its Unix
# socket) is the end-to-end probe: 200 proves sandbox-proxy -> guard socket -> guard.
[ -n "$(dc ps -q device-engine-guard)" ] || fail "device-engine-guard did not start with the default services"
st=""
for _ in $(seq 1 30); do
  st="$(probe worker /_capybara/challenge)"
  [ "$st" = "200" ] && break
  sleep 1
done
[ "$st" = "200" ] || fail "worker -> sandbox-proxy -> guard /_capybara/challenge: $st"
[ "$(probe worker /containers/json)" = "403" ] || fail "sandbox-proxy allowed /containers/json"
# Business bytes before an attest: the guard answers 403 and forwards nothing.
[ "$(probe worker /v1.44/version)" = "403" ] || fail "the guard forwarded /v1.44/version before an attest"
# every kernel role calls the sandbox provider: api (plugin UI routes), gateway (live views)
for role in api gateway; do
  [ "$(probe "$role" /_capybara/challenge)" = "200" ] || fail "$role cannot reach sandbox-proxy"
done
[ "$(probe web /_capybara/challenge)" = "0" ] || fail "web reaches sandbox-proxy"
echo "    no published port; api, worker and gateway reach the guard's challenge, /containers/json and an unattested /v1.44/version get 403; web can't reach it"

# Keep the isolated gateway review separate from both quickstart hash checks.
if [ -n "$ISOLATION_ENV" ]; then
  source "$ROOT/docker/test/compose-model-tls.bash"
fi

# The Web image checks send SIGTERM to web last. Isolate their variables and
# cleanup trap from the remaining Compose projects.
(
  source "$ROOT/docker/test/compose-web.bash"
)

# Each project below takes its own networks: free the main project's first (Docker has a limited
# number of address pools)
dc down -v --remove-orphans >/dev/null 2>&1

echo "==> PostgreSQL 14 on fresh volumes: db-roles fails, init and api do not start"
if dc14 up -d >"$TMP/pg14.log" 2>&1; then
  fail "compose up succeeded on PostgreSQL 14"
fi
# Into a variable first: with pipefail, grep -q exiting on the match fails `dc14 logs | grep -q`
pg14_log="$(dc14 logs --no-color db-roles)"
grep -qF "need PostgreSQL 16 or newer (server is 14" <<<"$pg14_log" \
  || fail "db-roles did not report the PostgreSQL version"
[ "$(docker inspect -f '{{.State.ExitCode}}' "$(dc14 ps -a -q db-roles)")" != "0" ] || fail "db-roles exited 0"
# Compose may create the init container, but never starts it
for id in $(dc14 ps -a -q init); do
  [ "$(docker inspect -f '{{.State.Status}}' "$id")" = "created" ] || fail "init started after db-roles failed"
done
if dc14 ps --status running --services | grep -qx api; then fail "api is running on PostgreSQL 14"; fi
echo "    db-roles: PostgreSQL 16 or newer is needed; init and api not started"
dc14 down -v --remove-orphans >/dev/null 2>&1

echo "==> a fresh isolation host without an Engine: init reviews and preseeds the isolation profile; api fails closed"
# init carries the isolation config like the serving roles, so it computes the isolation profile's
# batch hash, applies the release's preseed and readies the granted logins (no supervisor needed).
# Object storage runs only isolated: the CLI has none, so the builtin skills-core is left to the
# kernel, and api, which has no working Engine here, refuses to start without its required store.
mkdir -p "$TMP/iso-pg"
{
  grep -v '^CAPYBARA_WEB_PORT=' "$ENV_FILE"
  echo "CAPYBARA_EXTENSION_RUNTIME_IMAGE_ID=sha256:$(printf '2%.0s' $(seq 64))"
  echo "CAPYBARA_EXTENSION_ENGINE_STATE_DIRECTORY=/srv/capyiso-smoke"
  echo "CAPYBARA_EXTENSION_POSTGRES_SOCKET_DIR=$TMP/iso-pg"
  echo "CAPYBARA_EXTENSION_POSTGRES_SOCKET=$TMP/iso-pg/.s.PGSQL.5432"
} >"$TMP/iso.env"
ISOLATION_HASH="$(node -p 'require(process.argv[1]).reviews.available' "$ROOT/docker/bootstrap-preseed.json")"
dc_iso up -d api
iso_q() { dc_iso exec -T postgres psql -U capybara -d capybara -tAc "$1" | tr -d '[:space:]'; }
refused=""
for _ in $(seq 1 240); do
  iso_api_log="$(dc_iso logs --no-color api 2>/dev/null || true)"
  grep -qF "Required object storage object-store-s3" <<<"$iso_api_log" && refused=1 && break
  sleep 1
done
[ "$(docker inspect -f '{{.State.ExitCode}}' "$(dc_iso ps -a -q init)")" = "0" ] || fail "the isolation host's init failed"
[ -n "$refused" ] || fail "api on the isolation host without an Engine did not refuse to start without its object store"
id="$(dc_iso ps -q api)"
if [ -n "$id" ] && [ "$(docker inspect -f '{{.State.Health.Status}}' "$id" 2>/dev/null)" = "healthy" ]; then
  fail "api became healthy on the isolation host without an Engine"
fi
iso_init_log="$(dc_iso logs --no-color init)"
grep -qF "the bootstrap batch $ISOLATION_HASH (operator config)" <<<"$iso_init_log" \
  || fail "the isolation host's init did not apply the isolation profile's preseed ($ISOLATION_HASH)"
grep -qF "Every active extension login is ready" <<<"$iso_init_log" \
  || fail "the isolation host's init did not ready every extension login"
[ "$(iso_q "SELECT count(*) FROM capybara.extension_db_logins WHERE desired = 'active' AND state <> 'ready'")" = "0" ] \
  || fail "the isolation host has extension logins not ready"
if grep -qF "missing required approval" <<<"$iso_api_log"; then
  fail "the isolation host's start logged a missing required approval"
fi
echo "    isolation host: init applied $ISOLATION_HASH, every login ready; api refuses to start without its isolated store"
dc_iso down -v --remove-orphans >/dev/null 2>&1 || true

echo "PASS: compose smoke"
