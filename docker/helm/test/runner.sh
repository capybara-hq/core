#!/usr/bin/env bash
# Sourced only by smoke.sh on a fresh GitHub-hosted VM.
install_runner() {
  local url=https://storage.googleapis.com/gvisor/releases/release/20250707.0/x86_64
  (
    cd "$TMP"
    curl --retry 3 -fsSLO "$url/runsc"
    curl --retry 3 -fsSLO "$url/containerd-shim-runsc-v1"
    sha512sum -c <<'SUM'
348687c9a10c23a51da5dcffcd9e1866250b2a964aa1f599ccd706c41bf0b85823875d6edd5b4dbc1f2e9229eed6d9cb13193fc13b988d3ea614bed9b4ebe955  runsc
c171aeba73e56ad81e55dbd31b518401ca88ae3bcfa9d8209d3b28122b06e5c79e0fdb8bc25a748bc0426241bf5225f466f5ad138f61b488046e258bcf70a30d  containerd-shim-runsc-v1
SUM
    curl --retry 3 -fsSLO https://github.com/k3s-io/k3s/releases/download/v1.33.5+k3s1/k3s
    echo 'ba2bc6892347d5ddf7d9a1f50b4d6fe73c6c325eb16894aa95993ac143096725  k3s' | sha256sum -c -
    sudo install -m755 k3s runsc containerd-shim-runsc-v1 /usr/local/bin/
  )
  sudo mkdir -p /var/lib/rancher/k3s/agent/etc/containerd
  sudo tee /var/lib/rancher/k3s/agent/etc/containerd/config-v3.toml.tmpl >/dev/null <<'CONFIG'
{{ template "base" . }}
[plugins.'io.containerd.cri.v1.runtime'.containerd.runtimes.runsc]
  runtime_type = "io.containerd.runsc.v1"
[plugins.'io.containerd.cri.v1.runtime'.containerd.runtimes.runsc.options]
  TypeUrl = "io.containerd.runsc.v1.options"
  ConfigPath = "/etc/runsc.toml"
CONFIG
  printf '[runsc_config]\noci-seccomp = "true"\n' | sudo tee /etc/runsc.toml >/dev/null
  sudo systemd-run --unit=helm-smoke --property=Delegate=yes /usr/local/bin/k3s server \
    --disable=traefik --disable=servicelb --node-label=capybara.dev/runsc=true \
    --write-kubeconfig="$KUBECONFIG" --write-kubeconfig-mode=600
  timeout 120 bash -c 'until sudo test -s "$KUBECONFIG"; do sleep 1; done'
  sudo chown "$(id -u):$(id -g)" "$KUBECONFIG"
  timeout 180 bash -c 'until kubectl get nodes -o name 2>/dev/null | grep -q node/; do sleep 2; done'
  kubectl wait --for=condition=Ready nodes --all --timeout=3m
  kubectl -n kube-system rollout status deployment/coredns --timeout=3m
}

# Import one platform directly into k3s. Resolve the actual manifest from the OCI archive.
build_image() {
  local role=$1 archive="$TMP/$1.tar" repo="docker.io/capybara-smoke/$1" args=() digest
  case "$role" in
    web) args=(-f docker/web.Dockerfile) ;;
    extension-runtime) args=(-f docker/kernel.Dockerfile --target extension-runtime) ;;
    *) args=(-f docker/kernel.Dockerfile --build-arg "ROLES=$role") ;;
  esac
  docker buildx build --platform linux/amd64 --provenance=false --sbom=false \
    "${args[@]}" -t "$repo:test" --output "type=oci,dest=$archive" .
  digest=$(tar -xOf "$archive" index.json | jq -er '
    .manifests | select(length == 1) | .[0] |
    select(.mediaType == "application/vnd.oci.image.manifest.v1+json") | .digest')
  sudo k3s ctr images import --digests "$archive"
  sudo k3s crictl inspecti "$repo@$digest" >/dev/null
  rm "$archive"
  if [[ $role == api ]]; then api_image="$repo@$digest"; fi
  if [[ $role == extension-runtime ]]; then
    pins+=(--set-string "isolation.image=$digest,isolation.kubernetes.imageRepository=$repo")
  else
    pins+=(--set-string "images.$role.repository=$repo,images.$role.digest=$digest")
  fi
}
