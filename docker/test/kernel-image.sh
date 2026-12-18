#!/usr/bin/env bash
# Smoke test for docker/kernel.Dockerfile: builds the capybara-api / capybara-worker /
# capybara-gateway images, then against a throwaway PostgreSQL + Valkey + SeaweedFS (S3) network checks that
# `migrate`, `bootstrap` (the pinned packages downloaded from npm, installed once; a re-run does
# nothing and needs no network), `admin create --if-none --password-file`, `extensions list`, BullMQ and `start` work,
# that /readyz answers 200 for every role, and that the image holds no TypeScript sources or tsx.
# Written for bash 3.2 (macOS) too: empty arrays expand as ${a[@]+"${a[@]}"} under `set -u`.
#
# Usage: docker/test/kernel-image.sh            (from anywhere; needs Docker and node)
#   SKIP_BUILD=1       reuse existing capybara-<role>:test images
#   ROLES_TO_TEST="api" limit the roles (default: api worker gateway)
#   CAPYBARA_PACKAGES__NPM_REGISTRY  an npm mirror the containers download the bootstrap plugins from
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
# Versions the bootstrap manifest pins (the bootstrap step installs exactly these).
pin() { node -p "require(process.argv[1]).plugins.find((p) => p.name === process.argv[2]).version" "$ROOT/packages/kernel/bootstrap.json" "$1"; }
ROLES_TO_TEST="${ROLES_TO_TEST:-api worker gateway}"
ID="capybara-image-test-$$"
NET="$ID"
PG="$ID-pg"
VALKEY="$ID-valkey"
S3="$ID-s3"
S3_IMAGE="chrislusf/seaweedfs:4.48@sha256:4e61d15fd35994cb1e43e1e553dff106794841fd9a99ade2fc8c8bfce4d7872d"
S3_KEY="image-test-key"
S3_SECRET="image-test-secret-0123456789"
MASTER_KEY="$(head -c 32 /dev/urandom | base64)"
STARTED=()

cleanup() {
  local code=$?
  if [ "$code" -ne 0 ]; then
    for c in ${STARTED[@]+"${STARTED[@]}"}; do
      echo "---- logs of $c ----" >&2
      docker logs --tail 50 "$c" >&2 || true
    done
  fi
  docker rm -f ${STARTED[@]+"${STARTED[@]}"} "$PG" "$VALKEY" "$S3" >/dev/null 2>&1 || true
  docker network rm "$NET" >/dev/null 2>&1 || true
  exit "$code"
}
trap cleanup EXIT

fail() {
  echo "FAIL: $*" >&2
  exit 1
}

if [ "${SKIP_BUILD:-}" != "1" ]; then
  for role in $ROLES_TO_TEST; do
    echo "==> building capybara-$role:test"
    docker build -f "$ROOT/docker/kernel.Dockerfile" --build-arg "ROLES=$role" \
      -t "capybara-$role:test" "$ROOT"
  done
fi

echo "==> starting PostgreSQL, Valkey and SeaweedFS on network $NET"
docker network create "$NET" >/dev/null
docker run -d --name "$PG" --network "$NET" \
  -e POSTGRES_USER=capybara -e POSTGRES_PASSWORD=capybara -e POSTGRES_DB=capybara \
  postgres:17 >/dev/null
docker run -d --name "$VALKEY" --network "$NET" valkey/valkey:8.1.13@sha256:d7fbb828d41b0d6859be1f33d53f65b5f7c3f07a4052e6b83b3b3664d2f147cd >/dev/null
# The object store of the bootstrap plugin object-store-s3: the bootstrap's second pass stores the
# skills of the builtin entries (skills-core) there
S3_CONFIG="{\"identities\":[{\"name\":\"capybara\",\"credentials\":[{\"accessKey\":\"$S3_KEY\",\"secretKey\":\"$S3_SECRET\"}],\"actions\":[\"Admin\",\"Read\",\"List\",\"Tagging\",\"Write\"]}]}"
docker run -d --name "$S3" --network "$NET" -e "S3_CONFIG=$S3_CONFIG" --entrypoint sh "$S3_IMAGE" -c \
  'printf "%s" "$S3_CONFIG" > /tmp/s3.json && exec weed server -dir=/data -s3 -s3.port=8333 -s3.config=/tmp/s3.json' >/dev/null
for _ in $(seq 1 60); do
  # pg_isready over TCP: the init phase only listens on the socket.
  if docker exec "$PG" pg_isready -h 127.0.0.1 -U capybara >/dev/null 2>&1; then break; fi
  sleep 1
done
docker exec "$PG" pg_isready -h 127.0.0.1 -U capybara >/dev/null || fail "PostgreSQL did not start"
for _ in $(seq 1 60); do
  if docker exec "$S3" wget -q -O /dev/null http://127.0.0.1:8333/healthz >/dev/null 2>&1; then break; fi
  sleep 1
done
docker exec "$S3" wget -q -O /dev/null http://127.0.0.1:8333/healthz || fail "SeaweedFS S3 did not start"
docker exec "$S3" sh -c 'echo "s3.bucket.create -name capybara" | weed shell -master=127.0.0.1:9333' >/dev/null \
  || fail "could not create the bucket"

# The split database logins, as compose's db-roles step makes them: docker/db-roles.sql in one
# transaction as the bootstrap superuser `capybara`, after closing the `postgres` database to PUBLIC
# (split roles refuse a cluster with a database open to PUBLIC).
DB_PW="$(head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n')"
db_roles() {
  {
    echo "REVOKE CONNECT ON DATABASE postgres FROM PUBLIC;"
    echo "BEGIN;"
    for role in owner runtime provisioner; do
      echo "SELECT pg_catalog.set_config('capybara.bootstrap_${role}_password', '$DB_PW', true);"
    done
    cat "$ROOT/docker/db-roles.sql"
    printf '\nCOMMIT;\n'
  } | docker exec -i "$PG" psql -X -q -v ON_ERROR_STOP=1 -U capybara -d capybara >/dev/null
}
db_url() { echo "postgres://$1:$DB_PW@$PG:5432/capybara"; }
db_roles || fail "docker/db-roles.sql failed"

PRESEED="$(node -p 'JSON.stringify(Object.values(require(process.argv[1]).reviews))' "$ROOT/docker/bootstrap-preseed.json")"
ENV_ARGS=(
  -e "CAPYBARA_DB__URL=$(db_url capybara_runtime)"
  -e "CAPYBARA_DB__PROVISIONER_URL=$(db_url capybara_provisioner)"
  -e "CAPYBARA_DB__RLS=enforce"
  # The release's bootstrap review preseed, as compose passes it: the bootstrap grants the batch
  # before its second pass, which loads the object store for skills-core
  -e "CAPYBARA_BOOTSTRAP__APPROVED_REVIEWS=$PRESEED"
  -e "CAPYBARA_REDIS__URL=redis://$VALKEY:6379"
  -e "CAPYBARA_MASTER_KEY=$MASTER_KEY"
  # The official marketplace is on by default and on the internet: tests stay offline.
  -e "CAPYBARA_MARKETPLACES__OFFICIAL__ENABLED=false"
  -e "CAPYBARA_EXTENSION_CONFIG__OBJECT_STORE_S3__ENDPOINT=http://$S3:8333"
  -e "CAPYBARA_EXTENSION_CONFIG__OBJECT_STORE_S3__REGION=us-east-1"
  -e "CAPYBARA_EXTENSION_CONFIG__OBJECT_STORE_S3__BUCKET=capybara"
  -e "CAPYBARA_EXTENSION_CONFIG__OBJECT_STORE_S3__FORCE_PATH_STYLE=true"
  -e "CAPYBARA_EXTENSION_CONFIG__OBJECT_STORE_S3__ACCESS_KEY_ID=$S3_KEY"
  -e "CAPYBARA_EXTENSION_CONFIG__OBJECT_STORE_S3__SECRET_ACCESS_KEY=$S3_SECRET"
  # The object store is private (the docker network): extensions reach it through this alias
  -e "CAPYBARA_NET__PRIVATE_ENDPOINTS__OBJECT_STORE__ORIGIN=http://$S3:8333"
  -e 'CAPYBARA_NET__PRIVATE_ENDPOINTS__OBJECT_STORE__PLUGINS=["object-store-s3"]'
)
# The bootstrap step downloads the pinned plugins (the only network access of this test)
if [ -n "${CAPYBARA_PACKAGES__NPM_REGISTRY:-}" ]; then
  ENV_ARGS+=(-e "CAPYBARA_PACKAGES__NPM_REGISTRY=$CAPYBARA_PACKAGES__NPM_REGISTRY")
fi
API_IMAGE="capybara-$(echo "$ROLES_TO_TEST" | awk '{print $1}'):test"
run() { docker run --rm --network "$NET" "${ENV_ARGS[@]}" "$@"; }

echo "==> image contents ($API_IMAGE)"
[ "$(docker run --rm --entrypoint id "$API_IMAGE" -u)" = "10001" ] || fail "image does not run as uid 10001"
# Emitted .d.ts files are not sources (P-8); everything else ending in .ts under our packages is.
TS_FILES="$(docker run --rm --entrypoint sh "$API_IMAGE" -c \
  'find / -xdev \( -path "*/kernel/*" -o -path "*/@capybara-hq/*" -o -path "/app/dist/*" -o -path "/app/bin/*" \) -name "*.ts" ! -name "*.d.ts" 2>/dev/null; true')"
[ -z "$TS_FILES" ] || fail "TypeScript sources in the image: $(echo "$TS_FILES" | head -5)"
TSX="$(docker run --rm --entrypoint sh "$API_IMAGE" -c 'find /app/node_modules -path "*/node_modules/tsx"')"
[ -z "$TSX" ] || fail "tsx is in the image: $TSX"
docker run --rm --entrypoint sh "$API_IMAGE" -c 'test ! -e /app/src' || fail "/app/src exists in the image"
docker run --rm --entrypoint sh "$API_IMAGE" -c '! command -v npm && ! command -v corepack' >/dev/null \
  || fail "npm or corepack is in the image"
[ -n "$(docker run --rm --entrypoint sh "$API_IMAGE" -c 'ls /app/node_modules/@capybara-hq/kernel/src/migrations/*.sql')" ] \
  || fail "kernel migrations missing from the image"

# The offline bootstrap directory exists, empty: the image carries no plugin packages
[ "$(docker run --rm --entrypoint sh "$API_IMAGE" -c 'test -d /app/bootstrap && ls -A /app/bootstrap')" = "" ] \
  || fail "/app/bootstrap is missing or not empty"

echo "==> migrate (as capybara_owner)"
run -e "CAPYBARA_DB__MIGRATION_URL=$(db_url capybara_owner)" "$API_IMAGE" migrate

echo "==> bootstrap"
psql() { docker exec "$PG" psql -U capybara -tAc "$1"; }
OUT="$(run "$API_IMAGE" bootstrap)"
echo "$OUT"
echo "$OUT" | grep -q "openai-compatible $(pin openai-compatible): installed" || fail "bootstrap did not install openai-compatible"
echo "$OUT" | grep -q "object-store-s3 $(pin object-store-s3): installed" || fail "bootstrap did not install object-store-s3"
echo "$OUT" | grep -q "skills-core $(pin skills-core): imported into the catalog" || fail "bootstrap did not import skills-core"
[ "$(psql "SELECT count(*) FROM capybara.catalog_items WHERE name = 'skills-core' AND builtin AND scope = 'all' AND deleted_at IS NULL")" = "1" ] \
  || fail "skills-core is not a builtin catalog item"
# object-store-s3 is the one required bootstrap plugin (as compose-smoke.sh checks)
[ "$(psql "SELECT string_agg(name, ',' ORDER BY name) FROM capybara.extension_installs WHERE source = 'bootstrap' AND required AND desired_state = 'enabled'")" = "object-store-s3" ] \
  || fail "object-store-s3 is not the one required, enabled bootstrap install record"
[ "$(psql "SELECT count(*) FROM capybara.bootstrap_runs")" = "1" ] || fail "expected one bootstrap run"
OUT="$(run "$API_IMAGE" bootstrap)"
echo "$OUT" | grep -q "Bootstrap already done" || fail "a second bootstrap did not skip: $OUT"
[ "$(psql "SELECT count(*) FROM capybara.bootstrap_runs")" = "1" ] || fail "the second bootstrap ran again"

echo "==> extensions db-login reconcile"
# Every extension login desired active is made ready before the replicas start, as init does
run "$API_IMAGE" extensions db-login reconcile || fail "extension login reconcile failed"

echo "==> admin create --if-none --password-file"
admin_create() {
  docker run --rm --network "$NET" "${ENV_ARGS[@]}" --entrypoint sh "$API_IMAGE" -c \
    'printf "%s\n" "image-test-password-123" > /tmp/pw && exec node /app/bin/capybara.mjs admin create --login root --display-name Root --if-none --password-file /tmp/pw'
}
psql_count() {
  docker exec "$PG" psql -U capybara -tAc \
    "SELECT count(*) FROM capybara.accounts WHERE is_super_admin AND status = 'active'"
}
OUT="$(admin_create 2>&1)"
echo "$OUT" | grep -q "super admin created" || fail "first admin create did not create: $OUT"
[ "$(psql_count)" = "1" ] || fail "expected one super admin after the first admin create"
OUT="$(admin_create)"
echo "$OUT" | grep -q "super admin already exists; skipped" \
  || fail "second admin create --if-none did not skip: $OUT"
[ "$(psql_count)" = "1" ] || fail "the second admin create --if-none changed the admin count"

echo "==> BullMQ round trip"
docker run --rm --network "$NET" -e "REDIS_URL=redis://$VALKEY:6379" --entrypoint node "$API_IMAGE" -e '
const { createRequire } = require("node:module");
// The kernel package is a pnpm symlink; resolve from its real location like Node does.
const req = createRequire(require("node:fs").realpathSync("/app/node_modules/@capybara-hq/kernel/package.json"));
const { Queue, Worker } = req("bullmq");
const IORedis = req("ioredis");
const conn = () => new (IORedis.default ?? IORedis)(process.env.REDIS_URL, { maxRetriesPerRequest: null });
(async () => {
  const q = new Queue("image-smoke", { connection: conn() });
  const done = new Promise((resolve, reject) => {
    const w = new Worker("image-smoke", async (job) => job.data.n * 2, { connection: conn() });
    w.on("completed", (_job, result) => w.close().then(() => resolve(result)));
    w.on("failed", (_job, err) => reject(err));
  });
  await q.add("double", { n: 21 });
  const result = await Promise.race([done, new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), 15000))]);
  await q.close();
  if (result !== 42) throw new Error(`unexpected result ${result}`);
  console.log("bullmq ok");
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
' || fail "BullMQ round trip failed"

echo "==> extensions list"
LIST="$(run "$API_IMAGE" extensions list)"
echo "$LIST"
[ "$(echo "$LIST" | grep -c "	bootstrap	required	")" -eq 1 ] || fail "expected one required bootstrap plugin"
echo "$LIST" | grep -q "^openai-compatible	$(pin openai-compatible)	bootstrap	" || fail "openai-compatible missing"
echo "$LIST" | grep -q "^object-store-s3	$(pin object-store-s3)	bootstrap	" || fail "object-store-s3 missing"

for role in $ROLES_TO_TEST; do
  name="$ID-$role"
  echo "==> start capybara-$role:test"
  [ "$(docker run --rm --entrypoint printenv "capybara-$role:test" CAPYBARA_ROLES)" = "$role" ] \
    || fail "capybara-$role:test has the wrong default CAPYBARA_ROLES"
  docker run -d --name "$name" --network "$NET" "${ENV_ARGS[@]}" "capybara-$role:test" >/dev/null
  STARTED+=("$name")
  ok=""
  for _ in $(seq 1 60); do
    status="$(docker exec "$name" node -e \
      'fetch("http://127.0.0.1:8080/readyz").then((r) => console.log(r.status), () => console.log(0))' \
      2>/dev/null || echo 0)"
    if [ "$status" = "200" ]; then ok=1; break; fi
    sleep 1
  done
  [ -n "$ok" ] || fail "capybara-$role:test /readyz never returned 200 (last: $status)"
  echo "    /readyz 200"
done

echo "==> waiting for the image HEALTHCHECK"
for name in ${STARTED[@]+"${STARTED[@]}"}; do
  health=""
  for _ in $(seq 1 60); do
    health="$(docker inspect -f '{{.State.Health.Status}}' "$name")"
    [ "$health" = "healthy" ] && break
    sleep 1
  done
  [ "$health" = "healthy" ] || fail "$name health is $health"
done

echo "==> stop gracefully"
for name in ${STARTED[@]+"${STARTED[@]}"}; do
  docker stop -t 30 "$name" >/dev/null
  code="$(docker inspect -f '{{.State.ExitCode}}' "$name")"
  [ "$code" = "0" ] || fail "$name exited with $code after SIGTERM"
done

echo "PASS: kernel images ($ROLES_TO_TEST)"
