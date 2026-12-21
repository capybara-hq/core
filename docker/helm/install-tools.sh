#!/usr/bin/env bash
# Linux amd64 GitHub runners. Keep Helm aligned with render-snapshots.sh.
set -euo pipefail
cd "${RUNNER_TEMP:?}"
install_archive() {
  curl --retry 3 -fsSL "$1" -o download.tgz
  echo "$2  download.tgz" | sha256sum -c -
  tar -xzf download.tgz "$3"
}
install_archive https://get.helm.sh/helm-v3.16.4-linux-amd64.tar.gz \
  fc307327959aa38ed8f9f7e66d45492bb022a66c3e5da6063958254b9767d179 linux-amd64/helm
echo "$PWD/linux-amd64" >>"$GITHUB_PATH"
if [[ ${1:-} == --schemas ]]; then
  install_archive https://github.com/yannh/kubeconform/releases/download/v0.6.7/kubeconform-linux-amd64.tar.gz \
    95f14e87aa28c09d5941f11bd024c1d02fdc0303ccaa23f61cef67bc92619d73 kubeconform
  echo "$PWD" >>"$GITHUB_PATH"
fi
