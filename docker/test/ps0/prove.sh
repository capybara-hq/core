#!/usr/bin/env bash
# Run from the checkout root on a disposable Linux x86-64 runner.
set -euo pipefail
umask 077
export DOCKER_HOST=unix:///var/run/docker.sock
unset DOCKER_CONTEXT DOCKER_DEFAULT_PLATFORM
tmp=$(mktemp -d "${RUNNER_TEMP:-/tmp}/ps0.XXXXXXXX")
cleanup() {
  if [[ -s "$tmp/image" ]]; then
    docker image rm "$(cat "$tmp/image")" >/dev/null 2>&1 || echo "Image cleanup failed" >&2
  fi
  rm -rf -- "$tmp"
}
trap cleanup EXIT
phase=setup
trap 'echo "PS0 failed during $phase at prove.sh:$LINENO (exit $?)" >&2' ERR
mkdir -p "$tmp/scratch/source" "$tmp/docker"
git archive HEAD | tar -xf - -C "$tmp/scratch/source"
cd "$tmp"
export DOCKER_CONFIG="$tmp/docker"
cp scratch/source/docker/test/ps0/* .
phase=environment
uname -srm
docker version --format 'Docker client {{.Client.Version}} server {{.Server.Version}}'
node --version
python3 --version
pnpm --version
phase=controller
cc -Wall -Werror test_events.c -o test_events 2>cc.err
./test_events
python3 -B -m unittest 2>unit.err
python3 -B driver.py native 2>native.err
phase=compile
echo "Building kernel and SDK in temporary storage"
(
  cd scratch/source
  pnpm --filter @capybara-hq/kernel... install --frozen-lockfile --ignore-scripts
  pnpm exec tsc -b packages/kernel
) >compile.log 2>&1
phase=pin
env -i PATH=/usr/bin:/bin curl -q --proto '=https' -fs --max-time 60 --max-filesize 10485760 \
  -o scratch/pin.tgz https://registry.npmjs.org/@capybara-hq/plugin-object-store-s3/-/plugin-object-store-s3-0.1.0-rc.18.tgz
phase=archive-validation
node verify.mjs >verify.log 2>&1
phase=tree-verification
python3 -B stage.py >stage.log 2>&1
echo "Verified object-store-s3 rc.18 integrity, entry and six files"
phase=build
ctx=scratch/context
mkdir -m 700 "$ctx/ipc"
cp Dockerfile guard.c slot.c events.h worker.mjs "$ctx/"
chmod -R a+rX "$ctx/tree"
chmod 644 "$ctx/worker.mjs"
docker build --network none --iidfile image "$ctx" >build.log 2>&1
for phase in single six; do
  echo "Starting $phase slot checks"
  python3 -B -u driver.py "$phase" 2>"$phase.err"
done
