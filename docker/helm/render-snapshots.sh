#!/usr/bin/env bash
# Regenerates (or, with --check, verifies) the rendered chart snapshots in
# capybara/tests/snapshots/ with a pinned helm image. Needs only Docker.
#   docker/helm/render-snapshots.sh           # rewrite the snapshots
#   docker/helm/render-snapshots.sh --check   # fail when a snapshot is stale
# `--lint` runs `helm lint --strict` on every input set instead.
set -euo pipefail

HELM_IMAGE="${HELM_IMAGE:-alpine/helm:3.16.4}"
here="$(cd "$(dirname "$0")" && pwd)"
mode="${1:-write}"

helm() {
  docker run --rm -v "$here:/charts" -w /charts "$HELM_IMAGE" "$@"
}

# name -> values files (relative to docker/helm); later files win
declare -a names=(default test hpa)
declare -A values=(
  [default]="-f capybara/ci/default-values.yaml"
  [test]="-f test/values-test.yaml"
  [hpa]="-f capybara/ci/default-values.yaml -f capybara/ci/hpa-values.yaml"
)

snap="$here/capybara/tests/snapshots"
mkdir -p "$snap"
status=0
for n in "${names[@]}"; do
  # shellcheck disable=SC2086
  if [ "$mode" = "--lint" ]; then
    helm lint --strict capybara ${values[$n]}
    continue
  fi
  out="$(mktemp)"
  # shellcheck disable=SC2086
  helm template capybara capybara --namespace capybara ${values[$n]} >"$out"
  if [ "$mode" = "--check" ]; then
    if ! diff -u "$snap/$n.yaml" "$out"; then
      echo "snapshot $n is stale: run docker/helm/render-snapshots.sh" >&2
      status=1
    fi
    rm -f "$out"
  else
    chmod 644 "$out"
    mv "$out" "$snap/$n.yaml"
  fi
done
exit "$status"
