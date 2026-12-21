#!/usr/bin/env bash
# Offline only. Exercise the same artifact and SDK resolution as the deployment script.
set -euo pipefail
cd "$(dirname "$0")/../../../.."
node --test docker/helm/test/conformance/offline.test.mjs
tmp=$(mktemp -d "$PWD/packages/testing/.h3.XXXXXXXX")
trap 'find "$tmp" -depth -delete' EXIT
cp -R docker/helm/test/conformance/fixture "$tmp/"
INIT_CWD="$PWD" pnpm -s pack-plugin "$tmp/fixture" --out "$tmp/out"
tar -xzf "$tmp"/out/*.tgz -C "$tmp"
pnpm exec tsx --tsconfig tsconfig.base.json --conditions=@capybara-hq/source \
  docker/helm/test/conformance/packed.mjs "$tmp/package/dist/index.mjs"
