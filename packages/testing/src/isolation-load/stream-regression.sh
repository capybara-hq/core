#!/usr/bin/env bash
# Invoked only on the dedicated isolation-load runner. Preserve both images for AB/BA.
set -euo pipefail
[[ "$STREAM_BASE" =~ ^[0-9a-f]{40}$ ]] && git merge-base --is-ancestor "$STREAM_BASE" HEAD || {
  echo "::error::stream_base must be an ancestor commit SHA"
  exit 1
}
base="$RUNNER_TEMP/stream-base"
git worktree add --detach "$base" "$STREAM_BASE"
(
  cd "$base"
  pnpm install --frozen-lockfile
  docker buildx build --platform linux/amd64 --load --provenance=false \
    --target extension-runtime -f docker/kernel.Dockerfile -t capybara-extension-runtime:base \
    --cache-from type=gha,scope=extension-runtime-amd64 --cache-from type=gha,scope=kernel-amd64 .
)
docker save capybara-extension-runtime:base | docker -H "unix://$ENGINE_SOCKET" load
base_image=$(docker -H "unix://$ENGINE_SOCKET" image inspect -f '{{.Id}}' capybara-extension-runtime:base)
host="GitHub Actions $RUNNER_NAME ($RUNNER_OS/$RUNNER_ARCH), same-runner comparison only"
echo "$host" | tee "$OUT/host.txt" >> "$GITHUB_STEP_SUMMARY"
sample_revision() (
  local output="$OUT/$1" label=$2
  if [[ "$label" == base ]]; then
    cd "$base"
    export CAPYBARA_ISOLATION_LOAD_IMAGE="$base_image"
  fi
  mkdir -p "$output"
  git rev-parse HEAD > "$output/commit.txt"
  pnpm --filter @capybara-hq/testing isolation-load --profile ci --duration 60s --out "$output/ci"
  pnpm --filter @capybara-hq/testing isolation-load --profile capacity --mixes model-heavy \
    --max-steps 1 --start-members 500 --steady 60s --burst 30s --fairness 60s \
    --postgres-host "$host" --redis-host "$host" --out "$output/capacity"
  for dir in "$output/ci" "$output/capacity/model-heavy/step-01-500"; do
    test -s "$dir/samples-control.jsonl" && test -s "$dir/samples-isolated.jsonl" || exit 1
    node -e '
      const report = require(process.argv[1]);
      if (report.status !== "completed" || !report.arms?.isolated || !report.arms?.control) process.exit(1);
      console.log(process.argv[1], JSON.stringify(report.overhead));
    ' "$dir/report.json" >> "$GITHUB_STEP_SUMMARY"
  done
)
sample_revision ab-base base
sample_revision ab-head head
sample_revision ba-head head
sample_revision ba-base base
