#!/usr/bin/env bash
# Smoke test for docker/compose.yaml, run from scratch with locally built images:
#   1. prepare PostgreSQL roles, then first `up` without an admin password file: init migrates
#      as the schema owner and unsets the owner URL before bootstrap (downloads the two
#      plugins bootstrap.json pins from npm and installs them, once) but creates no admin (web setup hint), the
#      setup wizard is open and requires CAPYBARA_SETUP_TOKEN (refused without it, works with
#      it), every service becomes healthy, two worker replicas (--scale worker=2);
#   2. `up` again with the password file: init creates the super admin (bootstrap is already
#      done and does nothing); log in through web;
#   3. both workers refuse a model provider installed from a local tgz. The shipped bootstrap
#      provider openai-compatible completes conversation turns against a local echo service;
#   4. the upgrade order (`run --rm init`, then `up -d`): a failing one-off init exits with its
#      code and leaves api running untouched, a passing one skips the done bootstrap; then a third
#      `up`: init exits 0 again, bootstrap still ran only once, and there is still exactly
#      one super admin;
#   5. object storage on the web origin (the bootstrap plugin object-store-s3): an attachment's
#      presigned upload and download go through web's proxy (the client uses another Host than the
#      signed one, like behind a front proxy);
#   6. networks: web reaches only api, the gateway (device connections) and the S3 gateway; the default sandbox-proxy publishes no port and
#      only the kernel roles (api, worker, gateway) reach it;
#   7. PostgreSQL 14 on fresh volumes: init fails with a clear error and api never starts;
#   and the bootstrap review preseed (plan task 1.3f): the first up applies the release's preseed
#   (docker/bootstrap-preseed.json) with no approval step, and a stale preseed grants nothing,
#   leaves init passing (shadow mode) and makes the start log the approve command.
# (`pnpm check` keeps the inline haproxy config in sync with docker/sandbox-proxy/haproxy.cfg.)
# Written for bash 3.2 (macOS) too. Needs Docker (Compose v2.23+), node and curl on the host, and
# pnpm with dependencies installed unless MODEL_FAKE_TGZ is given; init needs the npm registry.
#
# Usage: docker/test/compose-smoke.sh
#   ISOLATION_CONFIG_ONLY=1   validate the Compose model and the read-only HAProxy container
#   SKIP_BUILD=1              reuse existing capybara-{api,worker,gateway,web}:test images
#   MODEL_FAKE_TGZ=<path>     use this model-fake package (e.g. from the pack-plugins CI job)
#                             instead of packing it with pnpm
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
# Versions the bootstrap manifest pins (init installs exactly these).
pin() { node -p "require(process.argv[1]).plugins.find((p) => p.name === process.argv[2]).version" "$ROOT/packages/kernel/bootstrap.json" "$1"; }
COMPOSE="$ROOT/docker/compose.yaml"
COMPOSE_BUILD="$ROOT/docker/compose.build.yaml"
SMOKE_MODEL="$ROOT/docker/test/compose-model.yaml"
PROJECT="capybara-smoke-$$"
PROJECT14="$PROJECT-pg14"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/capybara-compose-smoke.XXXXXX")"
ENV_FILE="$TMP/.env"
PW_FILE="$TMP/admin_password"
PW="compose-smoke-password-123"
ADMIN="root"

dc() { docker compose -p "$PROJECT" --env-file "$ENV_FILE" -f "$COMPOSE" -f "$SMOKE_MODEL" "$@"; }
dc14() { CAPYBARA_DB__MIGRATION_URL= docker compose -p "$PROJECT14" --env-file "$ENV_FILE" -f "$COMPOSE" -f "$TMP/pg14.yaml" "$@"; }

cleanup() {
  local code=$?
  if [ "$code" -ne 0 ]; then
    echo "---- compose ps ----" >&2
    dc ps -a >&2 2>/dev/null || true
    echo "---- compose logs (tail) ----" >&2
    dc logs --no-color --tail 40 >&2 2>/dev/null || true
    dc14 logs --no-color --tail 20 init >&2 2>/dev/null || true
  fi
  dc down -v --remove-orphans >/dev/null 2>&1 || true
  dc14 down -v --remove-orphans >/dev/null 2>&1 || true
  rm -rf "$TMP"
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
# A free host port for web: the public URL (and so the presigned URLs) must name it.
WEB_PORT="$(node -e 'const s = require("node:net").createServer().listen(0, "127.0.0.1", () => {
  console.log(s.address().port); s.close(); });')"
# Local images: no registry prefix, tag "test" (the tags docker/test/{kernel,web}-image.sh use).
OWNER_PASSWORD="$(hex 24)"
cat >"$ENV_FILE" <<EOF
CAPYBARA_IMAGE_PREFIX=
CAPYBARA_VERSION=test
CAPYBARA_WEB_PORT=$WEB_PORT
CAPYBARA_PUBLIC_URL=http://localhost:$WEB_PORT
POSTGRES_PASSWORD=$(head -c 18 /dev/urandom | base64 | tr -d '/+=')
CAPYBARA_DB_OWNER_PASSWORD=$OWNER_PASSWORD
CAPYBARA_DB_RUNTIME_PASSWORD=$(hex 24)
CAPYBARA_DB_PROVISIONER_PASSWORD=$(hex 24)
CAPYBARA_DB__MIGRATION_URL=postgres://capybara_owner:$OWNER_PASSWORD@postgres:5432/capybara
CAPYBARA_MASTER_KEY=$(head -c 32 /dev/urandom | base64)
CAPYBARA_S3_ACCESS_KEY=$(hex 12)
CAPYBARA_S3_SECRET_KEY=$(hex 24)
CAPYBARA_INIT_ADMIN_LOGIN=$ADMIN
CAPYBARA_INIT_ADMIN_NAME=Root
CAPYBARA_SETUP_TOKEN=$SETUP_TOKEN
CAPYBARA_OFFICIAL_MARKETPLACE=false
EOF
printf '%s\n' "$PW" >"$PW_FILE"
printf 'services:\n  postgres:\n    image: postgres:14\n' >"$TMP/pg14.yaml"

echo "==> compose config: published ports and networks"
CAPYBARA_DB__MIGRATION_URL=postgres://migration-probe@postgres/capybara \
  CAPYBARA_DB__EXTENSION_PROVISIONING_URL=postgres://provisioning-probe@postgres/capybara \
  CAPYBARA_DB__PROVISIONER_URL=postgres://provisioner-probe@postgres/capybara \
  dc config --format json >"$TMP/config.json"
node -e '
const assert = require("node:assert/strict");
const { services } = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
for (const [key, login, roles] of [
  ["CAPYBARA_DB__MIGRATION_URL", "migration-probe", ["api", "worker", "gateway", "web"]],
  ["CAPYBARA_DB__EXTENSION_PROVISIONING_URL", "provisioning-probe", ["api", "worker", "gateway", "web"]],
  // the worker reconciles extension logins too; api, gateway and web never get the URL
  ["CAPYBARA_DB__PROVISIONER_URL", "provisioner-probe", ["api", "gateway", "web"]],
]) {
  assert.equal(services.init.environment[key], `postgres://${login}@postgres/capybara`);
  for (const role of roles) {
    assert.equal(Object.hasOwn(services[role].environment ?? {}, key), false, `${role} receives ${key}`);
  }
}
' "$TMP/config.json"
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
if (!cfg.networks.sandbox.internal || nets(proxy).join(",") !== "sandbox") throw new Error("sandbox proxy network");
if (proxy.volumes.length !== 1 || proxy.volumes[0].source !== "/var/run/docker.sock" ||
    proxy.volumes[0].target !== "/var/run/docker.sock") throw new Error("sandbox proxy socket mount");
for (const role of ["api", "worker", "gateway"]) {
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
  export CAPYBARA_EXTENSION_ENGINE_SOCKET=/run/capybara-extension-docker/docker.sock
  overlay="$ROOT/docker/compose.extension-isolation.yaml"
  if CAPYBARA_EXTENSION_GUARD_DIGEST= dc -f "$overlay" config --quiet 2>"$TMP/isolation-no-digest.log"; then
    fail "extension-isolation accepted an empty guard image digest"
  fi
  grep -q 'CAPYBARA_EXTENSION_GUARD_DIGEST' "$TMP/isolation-no-digest.log" ||
    fail "extension-isolation did not report the missing guard image digest"
  CAPYBARA_EXTENSION_GUARD_DIGEST="$(printf '%064d' 1)" \
    dc -f "$overlay" --profile extension-isolation config --format json >"$TMP/isolation-config.json"
  echo "==> validate the read-only extension Engine proxy with $(docker compose version --short)"
  # A config-only render never creates the container or checks whether Compose can mount its config.
  CAPYBARA_EXTENSION_GUARD_DIGEST="$(printf '%064d' 1)" \
    dc -f "$overlay" --profile extension-isolation run --rm -T --no-deps \
      -e EXTENSION_ENGINE_GUARD=127.0.0.1:2376 --entrypoint haproxy extension-engine-proxy \
      -c -f /usr/local/etc/haproxy/haproxy.cfg
)
# The guard is on an isolated backend network. Only it receives the extension Engine socket.
node -e '
const assert = require("node:assert/strict");
const { services } = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
const on = (network) => Object.entries(services)
  .filter(([, service]) => Object.hasOwn(service.networks ?? {}, network))
  .map(([name]) => name).sort();
assert.deepEqual(on("extension-engine"), ["api", "extension-engine-proxy", "gateway", "worker"]);
assert.deepEqual(on("extension-engine-backend"), ["extension-engine-guard", "extension-engine-proxy"]);
assert.match(services["extension-engine-guard"].image, /capybara-extension-runtime:test@sha256:[a-f0-9]{64}$/);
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
  assert.equal(stage.bind.create_host_path, false, role);
}
for (const [name, service] of Object.entries(services)) {
  const ownsSocket = (service.volumes ?? []).some(
    ({ target }) => target === "/run/extension-engine/engine.sock",
  );
  assert.equal(ownsSocket, name === "extension-engine-guard", name);
}
' "$TMP/isolation-config.json"


if [ "${ISOLATION_CONFIG_ONLY:-}" = "1" ]; then
  echo "==> validate the base sandbox proxy's inline configuration"
  dc run --rm -T --no-deps --entrypoint haproxy sandbox-proxy -c -f /usr/local/etc/haproxy/haproxy.cfg
  exit 0
fi

if [ "${SKIP_BUILD:-}" != "1" ]; then
  echo "==> building the images (compose.build.yaml)"
  dc -f "$COMPOSE_BUILD" build api worker gateway web
fi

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

echo "==> prepare separate database logins"
dc --profile db-roles run --rm -T db-roles
echo "==> first up, no admin password file (init migrates as the owner and bootstraps after unsetting its URL)"
dc up -d --scale worker=2
wait_healthy postgres valkey seaweedfs api worker gateway web
[ "$(init_exit)" = "0" ] || fail "init exited with $(init_exit)"
init_log_has "web setup page" || fail "init did not print the web setup hint"
init_log_has "object-store-s3 $(pin object-store-s3): installed" || fail "init did not bootstrap object-store-s3"
init_log_has "Bootstrap done" || fail "init did not finish bootstrap with the migration URL unset"
[ "$(psql_q "SELECT tableowner FROM pg_tables WHERE schemaname = 'capybara' AND tablename = 'orgs'")" = "capybara_owner" ] \
  || fail "init did not migrate as the schema owner"
# "Ran once" is the DB count (bootstrap_once), not the log: init's log accumulates across restarts
bootstrap_once
echo "    init bootstrapped object-store-s3 (required, enabled)"
# The release's bootstrap review preseed (docker/bootstrap-preseed.json, the compose default of
# bootstrap.approvedReviews) matches this fresh deployment: init applied it, with no approval step
QUICKSTART_HASH="$(node -p 'require(process.argv[1]).reviews.not_configured' "$ROOT/docker/bootstrap-preseed.json")"
init_log_has "the bootstrap batch $QUICKSTART_HASH (operator config)" \
  || fail "init did not apply the release's bootstrap preseed ($QUICKSTART_HASH)"
[ "$(psql_q "SELECT count(*) FROM capybara.extension_revision_grants WHERE source <> 'operator_config'")" = "0" ] \
  || fail "a bootstrap grant was made other than from the preseed"
# The preseed grants the batch for real (the pins declare a purpose for every permission, P1.3):
# init approved it, every extension revision of the batch has a live grant from the preseed, and
# the shadow start gate has nothing missing. Reviewed from api, whose environment has the preseed
# and none of init's one-shot database URLs.
init_log_has "Approved the bootstrap batch $QUICKSTART_HASH (operator config)." \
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

echo "==> both workers refuse a locally installed model provider after approval and enablement"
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
dc run --rm --no-deps -T -v "$TMP/pkg:/pkg:ro" api extensions install "/pkg/${TGZ#./}" --yes
dc run --rm --no-deps -T api extensions approve model-fake --yes
dc run --rm --no-deps -T api extensions enable model-fake
[ "$(dc ps -q worker | sort | tr '\n' ' ')" = "$WORKERS_BEFORE" ] || fail "worker containers changed"
# Each worker replica reports its load result in extension_replica_status (replica id = <hostname>-...).
for id in $WORKERS_BEFORE; do
  host="$(docker inspect -f '{{.Config.Hostname}}' "$id")"
  ok=""
  for _ in $(seq 1 90); do
    st="$(psql_q "SELECT state FROM capybara.extension_replica_status WHERE plugin = 'model-fake' AND reason = 'import_failed' AND serving_sha256 IS NULL AND replica_id LIKE '$host-%' ORDER BY heartbeat_at DESC LIMIT 1")"
    [ "$st" = "failed" ] && ok=1 && break
    sleep 1
  done
  [ -n "$ok" ] || fail "worker $host did not refuse the local model provider"
  echo "    worker $host: local model provider refused"
done

echo "==> conversations through the shipped openai-compatible bootstrap pin"
out="$(api POST /api/v1/orgs '{"name":"Smoke"}')"
[ "${out%% *}" = "201" ] || fail "create org: $out"
ORG="$(json_get org.id)"
BASE="/api/v1/orgs/$ORG"
# Switch the optional bootstrap item on through its catalog route.
MODEL_ITEM="$(psql_q "SELECT id FROM capybara.catalog_items WHERE name = 'openai-compatible' AND owner_org_id IS NULL AND deleted_at IS NULL")"
[ -n "$MODEL_ITEM" ] || fail "the bootstrap catalog item openai-compatible is missing"
out="$(api PUT "$BASE/catalog/$MODEL_ITEM/switch" '{"enabled":true}')"
[ "${out%% *}" = "200" ] || fail "enable openai-compatible in the org: $out"
out="$(api POST "$BASE/agents" '{"definition":{"name":"Echo","instructions":"Echo.","model":{"provider":"openai-compatible","model":"smoke/echo"}},"visibility":"private"}')"
[ "${out%% *}" = "201" ] || fail "create agent: $out"
AGENT="$(json_get agent.id)"
# Several conversations so both worker replicas are likely to run a turn.
for n in 1 2 3 4; do
  out="$(api POST "$BASE/conversations" "{\"agentId\":\"$AGENT\"}")"
  [ "${out%% *}" = "201" ] || fail "create conversation: $out"
  CONV="$(json_get conversation.id)"
  out="$(api POST "$BASE/conversations/$CONV/messages" "{\"text\":\"echo:hello compose $n\"}")"
  [ "${out%% *}" = "202" ] || fail "send message: $out"
  ok=""
  for _ in $(seq 1 60); do
    out="$(api GET "$BASE/conversations/$CONV/events?after=0")"
    if echo "$out" | grep -q '"run_finished"'; then ok=1; break; fi
    if echo "$out" | grep -q '"run_failed"'; then fail "turn $n failed: $out"; fi
    sleep 1
  done
  [ -n "$ok" ] || fail "turn $n did not finish: $out"
  echo "$out" | grep -q '"assistant_message"' || fail "turn $n: no assistant message: $out"
  echo "$out" | grep -q "Smoke reply $n" || fail "turn $n: the reply is not the echo: $out"
done
echo "    4 turns finished with the echoed reply"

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
[ "$(init_exit)" = "0" ] || fail "init failed on a stale preseed (shadow mode never refuses)"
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

echo "==> third up: init exits 0, still one super admin"
dc up -d --scale worker=2
wait_healthy api worker gateway web
[ "$(init_exit)" = "0" ] || fail "init exited with $(init_exit) on the third up"
init_log_has "already exists; skipped" || fail "init did not skip the admin"
# The log holds every run of this container; that bootstrap did not run again is the DB count
bootstrap_once
[ "$(admin_count)" = "1" ] || fail "expected one super admin after the third up, got $(admin_count)"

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
st=""
for _ in $(seq 1 30); do
  st="$(probe worker /_ping)"
  [ "$st" = "200" ] && break
  sleep 1
done
[ "$st" = "200" ] || fail "worker -> sandbox-proxy /_ping: $st"
[ "$(probe worker /containers/json)" = "403" ] || fail "sandbox-proxy allowed /containers/json"
# every kernel role calls the sandbox provider: api (plugin UI routes), gateway (live views)
for role in api gateway; do
  [ "$(probe "$role" /_ping)" = "200" ] || fail "$role cannot reach sandbox-proxy"
done
[ "$(probe web /_ping)" = "0" ] || fail "web reaches sandbox-proxy"
echo "    no published port; api, worker and gateway get /_ping 200, /containers/json 403; web can't reach it"

echo "==> PostgreSQL 14 on fresh volumes: init fails, api does not start"
if dc14 up -d >"$TMP/pg14.log" 2>&1; then
  fail "compose up succeeded on PostgreSQL 14"
fi
dc14 logs --no-color init | grep -q "PostgreSQL 15 or newer is required (found 14" \
  || fail "init did not report the PostgreSQL version"
[ "$(docker inspect -f '{{.State.ExitCode}}' "$(dc14 ps -a -q init)")" != "0" ] || fail "init exited 0"
if dc14 ps --status running --services | grep -qx api; then fail "api is running on PostgreSQL 14"; fi
echo "    init: PostgreSQL 15 or newer is required; api not running"

echo "PASS: compose smoke"
