# Sourced last, after successful live checks. Run the startup path in a fresh kernel
# with each fault, with no other replicas writing probe results or starting lanes.
k get deployment capybara-api -o json | jq '
  {apiVersion:"v1",kind:"Pod",metadata:{name:"startup-control",labels:.spec.template.metadata.labels},
   spec:(.spec.template.spec + {restartPolicy:"Never"})}
  | del(.spec.containers[].livenessProbe,.spec.containers[].startupProbe)' >"$TMP/canary.json"
k scale deploy/capybara-worker deploy/capybara-api deploy/capybara-gateway --replicas=0
k wait --for=delete pod -l capybara.dev/isolation-link=true --timeout=3m

control() {
  local expected=$1 before
  before=$(query "SELECT clock_timestamp()")
  k create -f "$TMP/canary.json"
  local condition="ok"
  if [[ $expected != available ]]; then condition="NOT ok AND failed_check='$expected'"; fi
  await_sql 180 "SELECT $condition FROM capybara.extension_kubernetes_probe
    WHERE deployment_id='$deployment' AND checked_at > '$before'::timestamptz"
  if [[ $expected == available ]]; then
    k wait pod/startup-control --for=condition=Ready --timeout=3m
  else
    k wait pod/startup-control --for=jsonpath='{.status.phase}'=Failed --timeout=3m
    k logs startup-control >"$TMP/control.log"
    grep -qF 'Required object storage object-store-s3' "$TMP/control.log"
  fi
  k delete pod/startup-control --wait --timeout=2m
}
save_resource() {
  kubectl get "$@" -o json | jq 'del(.metadata.uid,.metadata.creationTimestamp,
    .metadata.managedFields,.metadata.resourceVersion,.metadata.generation)' >"$TMP/restore.json"
}
control available
save_resource validatingadmissionpolicybinding capybara-sandbox-shape
kubectl delete -f "$TMP/restore.json"
control admission_policy
kubectl create -f "$TMP/restore.json"

# Allow the probe's second TCP connection only between the two test namespaces.
kubectl -n capybara-sandboxes get networkpolicy sandbox-link -o json |
  jq '{apiVersion,kind,metadata:{name:"probe-control"},spec} | del(.spec.egress[].ports)' |
  kubectl -n capybara-sandboxes create -f -
k get networkpolicy capybara-link -o json |
  jq '{apiVersion,kind,metadata:{name:"probe-control"},spec} | del(.spec.ingress[].ports)' |
  k create -f -
control network_policy
k delete networkpolicy probe-control
kubectl -n capybara-sandboxes delete networkpolicy probe-control

save_resource runtimeclass capybara-gvisor
kubectl delete -f "$TMP/restore.json"
control runtime_class
kubectl create -f "$TMP/restore.json"

# Change the admission pin to a different locally built manifest. The real
# extension pin must now fail the positive dry run before a pull is attempted.
save_resource configmap capybara-sandbox-shape -n capybara-sandboxes
other=$(jq -er '.spec.containers[0].image | split("@")[1]' "$TMP/canary.json")
jq --arg digest "$other" '.data.image |= (split("@")[0]+"@"+$digest)' "$TMP/restore.json" |
  kubectl -n capybara-sandboxes apply -f -
control admission_policy
kubectl -n capybara-sandboxes apply -f "$TMP/restore.json"

save_resource clusterrole capybara-isolation
jq '.rules |= map(select(.resources != ["tokenreviews"]))' "$TMP/restore.json" | kubectl apply -f -
control api_access
kubectl apply -f "$TMP/restore.json"
control available
