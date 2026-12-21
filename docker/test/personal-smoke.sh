#!/bin/sh
# From a checkout with Node and Compose. Only "config" uses the real Docker CLI.
set -eu
cd "$(dirname "$0")/../.."
umask 077
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
real_docker=$(command -v docker)
export real_home="$HOME"
export real_docker HOME="$tmp/home" PATH="$tmp:$PATH"
unset DOCKER_HOST DOCKER_CONTEXT CAPYBARA_DOCKER_GID
mkdir "$HOME"
state=$HOME/.capybara-personal
cat >"$tmp/docker" <<'MOCK'
#!/bin/sh
set -eu
printf '%s\n' "$*" >>"$HOME/args"
case "$*" in
  "context inspect"*) echo "${endpoint:-unix:///var/run/docker.sock}" ;;
  "info"*) echo "${engine:-local}" ;;
  "compose version"*) echo 5.8.1 ;;
  "ps "*|"network ls "*)
    case "$*" in *'id={{.Label'*) ;; *) exit 2 ;; esac
    if [ "${failure:-}" = unlabelled ]; then echo id=
    elif [ -f "$HOME/up" ]; then echo "id=$(cat "$HOME/up")"; fi ;;
  "volume ls "*)
    if [ -f "$HOME/up" ]; then
      for v in pgdata valkeydata seaweedfsdata; do
        echo "capybara-personal_$v $(cat "$HOME/up")"
      done
    fi ;;
  "compose "*stop) touch "$HOME/stopped" ;;
  "compose "*up*)
    test "$DOCKER_HOST" = unix:///var/run/docker.sock
    case "$*" in *"--wait --wait-timeout 300"*) ;; *) exit 2 ;; esac
    if [ "${failure:-}" = pull ]; then exit 1; fi
    if [ "${failure:-}" = hang ]; then
      sleep 8 &
      echo "$!" >"$HOME/hung"
      wait
      exit 0
    fi
    # Forward only a fixed config command. No path through this mock can start containers.
    HOME="$real_home" "$real_docker" compose --env-file /dev/null -p capybara-personal -f "$fixture" config --format json >"$HOME/config"
    cp "$HOME/.capybara-personal/deployment-id" "$HOME/up"
    case ${failure:-} in
      port) echo 'port is already allocated' >&2; exit 1 ;;
      unhealthy) echo 'container is unhealthy' >&2; exit 1 ;;
    esac ;;
  *) exit 2 ;;
esac
MOCK
cat >"$tmp/curl" <<'MOCK'
#!/bin/sh
echo "$*" >>"$HOME/args"
test "${failure:-}" != curl
MOCK
chmod +x "$tmp/docker" "$tmp/curl"
export fixture="$PWD/docker/compose.personal.yaml"
launch() { ./docker/personal.sh "$@" >>"$tmp/output" 2>&1; }
fail() { echo "personal smoke failed at $1" >&2; exit 1; }
refuse() {
  : >"$tmp/last"
  if ./docker/personal.sh >"$tmp/last" 2>&1; then fail "$1"; fi
  cat "$tmp/last" >>"$tmp/output"
  grep -Ei "$1" "$tmp/last" >/dev/null || fail "$1 diagnostic"
}
(endpoint=ssh://invalid refuse 'local|remote|unix')
(failure=unlabelled refuse 'conflict')
test ! -e "$state"
test ! -e "$HOME/up"
(failure=pull refuse "registry")
test ! -e "$state/started"
# Postgres can have committed state before the web port fails to bind.
(failure=port refuse 'port|3080')
mv "$HOME/up" "$HOME/saved"
refuse 'conflict|restore|missing'
test ! -e "$HOME/up"
mv "$HOME/saved" "$HOME/up"
(PERSONAL_START_TIMEOUT=1 failure=hang refuse 'deadline|time.?out|timed out')
test ! -e "$state.lock"
test -s "$HOME/hung"
if kill -0 "$(cat "$HOME/hung")" 2>/dev/null; then fail "orphaned child"; fi
launch || fail start
test -s "$state/setup-token"
grep -q '127.0.0.1:3080/setup' "$tmp/output"
grep -q 'setup-token' "$tmp/output"
cp -Rp "$state" "$tmp/snapshot"
test_home="$HOME" HOME="$real_home" node <<'JS'
const fs = require("node:fs");
const assert = require("node:assert/strict");
/** @param {string} file */
const read = file => fs.readFileSync(file, "utf8");
const model = JSON.parse(read(process.env.test_home + "/config"));
const names = ["postgres","db-roles","valkey","seaweedfs","seaweedfs-s3","createbuckets","init","api","gateway","worker","web"];
assert.deepEqual(Object.keys(model.services).sort(), names.sort());
const version = JSON.parse(read("apps/capybara/package.json")).version;
const review = JSON.parse(read("docker/bootstrap-preseed.json")).reviews.not_configured;
for (const [name, service] of Object.entries(model.services)) {
  const env = service.environment || {};
  const ports = service.ports || [];
  assert.equal(ports.length, name === "web" ? 1 : 0);
  for (const p of ports) {
    assert.equal(p.host_ip, "127.0.0.1");
    assert.equal(p.published, "3080");
  }
  assert(!service.privileged && !service.network_mode);
  assert(!/docker\.sock|sandbox-proxy|ENGINE_GUARD|__ISOLATION|AUTO_APPROVE/.test(JSON.stringify(service)));
  if (["init","api","worker","gateway","web"].includes(name)) {
    assert.equal(service.image, "ghcr.io/capybara-hq/capybara-" + (name === "init" ? "api" : name) + ":" + version);
    if (name !== "web") assert(env.CAPYBARA_MASTER_KEY_FILE);
  }
  assert(Boolean(env.CAPYBARA_AUTH__SETUP_TOKEN_FILE) === (name === "api"));
  if (name === "api") {
    assert.equal(env.CAPYBARA_AUTH__COOKIE_SECURE, "false");
    assert.equal(env.CAPYBARA_HTTP__PUBLIC_URL, "http://127.0.0.1:3080");
  }
  if (name === "init") assert.deepEqual(JSON.parse(env.CAPYBARA_BOOTSTRAP__APPROVED_REVIEWS), [review]);
  for (const [key,value] of Object.entries(env)) {
    if (key.endsWith("_FILE")) assert(service.secrets.some(/** @param {{target:string}} s */ s => [s.target, "/run/secrets/" + s.target].includes(value)), key);
  }
}
JS
launch stop || fail stop
test -f "$HOME/stopped"
launch || fail restart
diff -qr "$tmp/snapshot" "$state" >/dev/null || fail persistence
(engine=other refuse 'engine|daemon|Docker')
(failure=port refuse 'port|3080')
(failure=unhealthy refuse 'health|ready|startup')
(failure=curl refuse 'ready|web|setup')
chmod 644 "$state/master-key"
refuse 'private|permissions'
chmod 600 "$state/master-key"
rm "$state/master-key"
refuse 'missing|inconsistent|restore'
test ! -e "$state/master-key"
mv "$state" "$tmp/orphan"
refuse 'conflict|restore|existing|state'
test ! -e "$state/master-key"
test_home="$HOME" HOME="$real_home" node <<'JS'
const fs = require("node:fs");
const assert = require("node:assert/strict");
const home = process.env.test_home;
const artifacts = ["/args","/../output","/config"].map(file => fs.readFileSync(home + file, "utf8")).join("\n");
const dir = home + "/../snapshot";
for (const file of ["", ...fs.readdirSync(dir)]) {
  const path = dir + "/" + file;
  assert.equal(fs.statSync(path).mode & 0o077, 0, file);
}
for (const file of ["master-key","setup-token","pg","runtime","owner","provisioner","s3-access","s3-secret"]) {
  const path = dir + "/" + file;
  assert(!artifacts.includes(fs.readFileSync(path,"utf8").trim()), file);
}
JS
echo 'personal smoke passed'
