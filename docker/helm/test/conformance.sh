#!/usr/bin/env bash
# Run once against a fresh H3 deployment after the model-fake turn.
set +x
set -euo pipefail
umask 077
: "${WEB:?}" "${JAR:?}" "${NS:?}" "${KUBECONFIG:?}" "${ROOT:?}" "${ORG:?}" "${BASE:?}" "${AGENT:?}"
[[ "$WEB" == http://localhost:3000 && "$BASE" == "/api/v1/orgs/$ORG" && -s "$JAR" ]]
cd "$ROOT"
# Stage alongside the testing package for its workspace SDK and zod resolution.
tmp=$(mktemp -d "$ROOT/packages/testing/.h3.XXXXXXXX")
trap 'find "$tmp" -depth -delete' EXIT
cp -R docker/helm/test/conformance/fixture "$tmp/"
INIT_CWD="$ROOT" pnpm -s pack-plugin "$tmp/fixture" --out "$tmp/out"
node docker/helm/test/conformance/live.mjs "$tmp"/out/*.tgz
