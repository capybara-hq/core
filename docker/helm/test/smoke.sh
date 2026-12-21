#!/usr/bin/env bash
# Fresh disposable GitHub runner only. No ambient cluster credentials.
set -euo pipefail
[[ ${GITHUB_ACTIONS:-} == true && ${HELM_SMOKE_RUNNER:-} == github-hosted &&
   ${GITHUB_REPOSITORY:-} == capybara-hq/core && ${GITHUB_REF:-} == refs/heads/main &&
   ! -e /var/lib/rancher/k3s ]] || exit 1
bash docker/helm/test/preflight.sh
export ROOT="$PWD" NS=capybara WEB=http://localhost:3000
TMP=$(mktemp -d)
export KUBECONFIG="$TMP/kubeconfig" JAR="$TMP/cookies"
cleanup() {
  if [[ -n ${forward:-} ]]; then kill "$forward" 2>/dev/null || true; fi
  sudo systemctl stop helm-smoke.service || true
  rm -rf "$TMP"
}
trap cleanup EXIT
source docker/helm/test/runner.sh

# Require the exact two reviewed manifests to resolve on this node platform.
for pin in "$SANDBOX_IMAGE" "$EGRESS_IMAGE"; do
  docker buildx imagetools inspect --raw "$pin" | jq -e '.config.digest and .layers and (has("manifests")|not)' >/dev/null
  docker pull --platform linux/amd64 "$pin"
  [[ $(docker image inspect --format '{{.Os}}/{{.Architecture}}' "$pin") == linux/amd64 ]]
done
install_runner
pins=()
for role in api worker gateway extension-runtime web; do build_image "$role"; done
k() { kubectl -n "$NS" "$@"; }
query() { k exec statefulset/postgres -- psql -X -U capybara -d capybara -Atqc "$1"; }
await_sql() {
  local end=$((SECONDS+$1))
  until [[ $(query "$2") == t ]]; do
    (( SECONDS < end )) || { echo "Timed out: $2" >&2; return 1; }
    sleep 2
  done
}
docker/helm/test/create-secrets.sh
kubectl apply -k docker/helm/test
k wait --for=condition=complete job/db-roles job/createbuckets --timeout=10m
k rollout status statefulset/valkey --timeout=5m
# A listening TCP socket separate from both the kernel and the database.
k run private-control --image="$api_image" \
  --image-pull-policy=IfNotPresent --port=9000 --command -- node -e \
  'require("node:net").createServer(s=>s.end()).listen(9000,"0.0.0.0")'
k expose pod private-control --port=9000
k wait --for=condition=Ready pod/private-control --timeout=2m
deployment=$(cat /proc/sys/kernel/random/uuid)
# Reserve an address in the static portion of the fresh k3s Service range.
jq -n --arg id "$deployment" --arg review "$(jq -er .reviews.available docker/bootstrap-preseed.json)" \
  --arg private "$(k get svc private-control -o jsonpath='{.spec.clusterIP}')" \
  --arg dns "$(kubectl -n kube-system get svc kube-dns -o jsonpath='{.spec.clusterIP}')" \
  --arg public "$PUBLIC_IP" --arg port "$PUBLIC_PORT" \
  --arg sandbox "$SANDBOX_IMAGE" --arg egress "$EGRESS_IMAGE" --arg agent "$AGENT_DIGEST" '
  {deploymentId:$id, migrations:{approveBootstrap:true},config:{bootstrap:{approvedReviews:[$review]}},
   api:{replicas:1},worker:{replicas:1},gateway:{replicas:2},web:{replicas:1},
   isolation:{enabled:true,kubernetes:{launchWaitMs:90000}},
   devices:{enabled:true,sandboxImage:$sandbox,egressImage:$egress,agentDigest:$agent,
     kubernetes:{storageClass:"local-path"},probeTargets:{
     kernel:{host:"10.43.0.25",port:8080},private:{host:$private,port:9000},
     dns:{host:$dns,port:53},public:{host:$public,port:($port|tonumber)}}}}' >"$TMP/values.json"
helm install capybara docker/helm/capybara -n "$NS" -f docker/helm/test/values-test.yaml \
  -f "$TMP/values.json" "${pins[@]}" --wait --wait-for-jobs --timeout 15m
for role in api worker gateway web; do k rollout status deployment/capybara-"$role" --timeout=5m; done
await_sql 600 "SELECT ok FROM capybara.device_kubernetes_probe WHERE deployment_id='$deployment' AND checked_at > now()-interval '20 minutes'"
k port-forward svc/capybara-web 3000:3000 >"$TMP/forward.log" 2>&1 &
forward=$!
curl --retry 30 --retry-connrefused --retry-delay 1 -fsS "$WEB/api/v1/setup" >/dev/null
source docker/helm/test/model-turn.sh
bash docker/helm/test/conformance.sh
source docker/helm/test/guardrails.sh
