#!/usr/bin/env bash
set -euo pipefail

harness=$(cd "$(dirname "$0")" && pwd)
cd "$harness/../../.."
out=$1
seconds=$2
vus=$3
turns=$4
shift 4
mkdir -p "$out"
out=$(cd "$out" && pwd)

export BENCH_PG_CONTAINER="capybara-rls-$$-pg"
redis_container="capybara-rls-$$-redis"
patch_applied=false
cleanup() {
  docker rm -f "$BENCH_PG_CONTAINER" "$redis_container" >/dev/null 2>&1 || true
  if "$patch_applied"; then
    git apply --reverse "$harness/equal-cache.patch"
  fi
}
trap cleanup EXIT

# Give both modes the same ReadPlans implementation for this comparison only.
# Use a dedicated checkout. The patch is removed when the benchmark exits.
git apply "$harness/equal-cache.patch"
patch_applied=true

pg_image=pgvector/pgvector@sha256:b513c48566e4777cd3370451400000c78eda6a08131d68f4c31d4a76f27bd8fd
redis_image=valkey/valkey@sha256:640c5e62cea04b6d6f2084232651d0cc70362d31f4f805e7be94dbed6855e8f2
docker run --rm -d --name "$BENCH_PG_CONTAINER" -e POSTGRES_PASSWORD=bench \
  -p 127.0.0.1::5432 "$pg_image" \
  -c shared_preload_libraries=pg_stat_statements -c pg_stat_statements.track_planning=on >/dev/null
docker run --rm -d --name "$redis_container" -p 127.0.0.1::6379 "$redis_image" >/dev/null

deadline=$((SECONDS + 60))
until docker exec "$BENCH_PG_CONTAINER" pg_isready -h 127.0.0.1 -U postgres >/dev/null; do
  if (( SECONDS >= deadline )); then
    docker logs "$BENCH_PG_CONTAINER" >&2
    exit 1
  fi
  sleep 0.25
done

export BENCH_PG_PORT=$(docker port "$BENCH_PG_CONTAINER" 5432 | cut -d: -f2)
export BENCH_REDIS_PORT=$(docker port "$redis_container" 6379 | cut -d: -f2)
{
  git rev-parse HEAD
  node --version
  docker info --format '{{.NCPU}} VM CPUs {{.MemTotal}} bytes VM memory'
  docker exec "$BENCH_PG_CONTAINER" psql -U postgres -XAtq -c 'select version()'
  printf 'seconds=%s vus=%s turns=%s order=%s\n' "$seconds" "$vus" "$turns" "$*"
} >"$out/metadata.txt"

export BENCH_REDIS_DB=0
for mode in "$@"; do
  ((BENCH_REDIS_DB+=1))
  file="$out/$BENCH_REDIS_DB-$mode"
  pnpm exec tsx --tsconfig tsconfig.base.json --conditions=@capybara-hq/source \
    "$harness/fixture.ts" "$mode" "$seconds" "$vus" "$turns" >"$file.json" 2>"$file.log"
done
