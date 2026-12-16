#!/usr/bin/env bash
# Acquisition and compilation only. Give this script a new path below private runner temp.
set -euo pipefail
umask 077
[[ $# == 1 && $1 == /* && ! -e $1 && ! -L $1 ]]
[[ $(uname -sm) == "Linux x86_64" && $(node -v) == v24.15.0 && $(pnpm --version) == 10.34.3 ]]
script=$(realpath "$(dirname "$0")/project.mjs")
mkdir -- "$1"
cd -- "$1"
[[ $(pwd -P) == "$1" && ! -e node_modules ]]
export HOME="$1/home" XDG_CACHE_HOME="$1/cache" GIT_CONFIG_NOSYSTEM=1 GIT_TERMINAL_PROMPT=0
mkdir home
fetch_revision() {
  local repo=$1 dest=$2 commit=$3 lock=$4
  git init -q "$dest"
  git -C "$dest" fetch --no-tags --depth=1 "https://github.com/capybara-hq/$repo.git" "$commit"
  [[ $(git -C "$dest" rev-parse 'FETCH_HEAD^{commit}') == "$commit" ]]
  [[ $(git -C "$dest" rev-parse "$commit:pnpm-lock.yaml") == "$lock" ]]
  git -C "$dest" checkout -q --detach "$commit"
}
fetch_revision core core 1e310cbeaff7990674bf15b445e624b96ddbdfe6 34bcd2317f2afba405c46aa221e2bbefaa555813
fetch_revision plugins AB 5c55866c3540f90051cd31e5366a2da493738779 a712cffaf0660940358b69524a13660ef482f912
fetch_revision plugins C 0b0eb7c94d73924f400e6e09df9131827b4c2e2f 102931e1a5bf36c882e6d2f7ca810ca849a2f075
old=cd02665a6ef5dedfe1f914475a8978f43ef32358
git -C core fetch --depth=1 --no-tags https://github.com/capybara-hq/core.git "$old"
[[ $(git -C core rev-parse 'FETCH_HEAD^{commit}') == "$old" ]]
git -C core show "$old:packages/plugin-sdk/src/config-url-fetch.ts" > historical.ts
pool=121a7147eb2ed6ba47e7554a3707f7f8d3db96a9
git -C core fetch --depth=1 --no-tags https://github.com/capybara-hq/core.git "$pool"
[[ $(git -C core rev-parse 'FETCH_HEAD^{commit}') == "$pool" ]]
git -C core cat-file blob "$pool:packages/kernel/src/net/pinned-client-pool.ts" > pool.ts
restore() (
  cd "$1"
  shift
  pnpm "$@" install --frozen-lockfile --ignore-scripts --store-dir "$PWD/store"
  git diff --exit-code --quiet HEAD
)
restore core --filter . --filter ./packages/kernel --filter ./packages/plugin-sdk --filter ./packages/testing --filter ./packages/plugin-tools --filter ./packages/plugin-client
restore C --filter ./plugins/ark --filter ./plugins/bailian --filter ./plugins/deepseek
node "$script" "$pool"
