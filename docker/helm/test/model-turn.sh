# Sourced by smoke.sh. Use the web routes and review contract from compose-smoke.sh.
api() {
  curl --fail --silent --show-error --max-time 30 -X "$1" -b "$JAR" -c "$JAR" \
    -H 'x-capybara-csrf: 1' -H 'content-type: application/json' "${@:3}" "$WEB$2"
}
k get secret capybara-admin -o json | jq -c '{login:"admin",password:(.data.password|@base64d)}' |
  api POST /api/v1/auth/login --data-binary @- >/dev/null
api GET /api/v1/admin/extension-isolation | jq -e '
 .state=="available" and (.replicas|length>0) and all(.replicas[];.state=="available" and .failedCheck==null)' >/dev/null

mkdir "$TMP/pkg"
INIT_CWD="$ROOT" pnpm -s pack-plugin plugins/model-fake --out "$TMP/pkg"
packages=("$TMP/pkg/"*.tgz)
[[ ${#packages[@]} == 1 && -f ${packages[0]} ]]
curl -fsS -b "$JAR" -c "$JAR" -H 'x-capybara-csrf: 1' -H 'content-type: application/octet-stream' \
  --data-binary "@${packages[0]}" "$WEB/api/v1/admin/catalog/import/file" >"$TMP/review"
staging=$(jq -er '.stagingId' "$TMP/review")
jq -ce '.review | select(.extension.revision.acknowledge==[]) |
 {reviewHash,fullAccessAcknowledgement:{reviewHash:.extension.revision.hash,realms:[]}}' "$TMP/review" >"$TMP/approval"
api POST "/api/v1/admin/catalog/imports/$staging/confirm" --data-binary "@$TMP/approval" >/dev/null
await_sql 180 "SELECT EXISTS(SELECT 1 FROM capybara.extension_replica_status s
 JOIN capybara.extension_replica_isolation i USING (replica_id)
 CROSS JOIN LATERAL jsonb_array_elements(i.placement) p
 WHERE s.plugin='model-fake' AND s.state='loaded' AND s.replica_id LIKE 'capybara-worker-%'
 AND p.value->>'plugin'=s.plugin AND p.value->>'placement'='isolated')"
ORG=$(api POST /api/v1/orgs -d '{"name":"Helm smoke"}' | jq -er '.org.id')
BASE="/api/v1/orgs/$ORG"
item=$(query "SELECT id FROM capybara.catalog_items WHERE name='model-fake' AND owner_org_id IS NULL AND deleted_at IS NULL")
[[ -n "$item" ]]
api PUT "$BASE/catalog/$item/switch" -d '{"enabled":true}' >/dev/null
AGENT=$(api POST "$BASE/agents" -d '{"definition":{"name":"Echo","instructions":"Echo.","model":{"provider":"model-fake","model":"fake-1"}},"visibility":"private"}' | jq -er '.agent.id')
export ORG BASE AGENT
conversation=$(api POST "$BASE/conversations" -d "{\"agentId\":\"$AGENT\"}" | jq -er '.conversation.id')
api POST "$BASE/conversations/$conversation/messages" -d '{"text":"echo:helm-turn-ok"}' >/dev/null
end=$((SECONDS+120))
while true; do
  api GET "$BASE/conversations/$conversation/events?after=0" >"$TMP/events"
  if grep -q '"run_failed"' "$TMP/events"; then exit 1; fi
  if grep -q '"run_finished"' "$TMP/events"; then break; fi
  (( SECONDS < end )) || exit 1
  sleep 1
done
grep -q '"assistant_message"' "$TMP/events"
grep -q '"helm-turn-ok"' "$TMP/events"
