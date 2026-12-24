# Sourced after the shipped preseed checks. Only this ephemeral project gets a test CA.
[ "$PRESEED_PROFILE" = available ] && [ -n "$ISOLATION_ENV" ] || fail "expected isolation"
export SMOKE_TLS_DIR="$TMP/tls"
mkdir -m 700 "$SMOKE_TLS_DIR"
(
  cd "$SMOKE_TLS_DIR"
  umask 077
  openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=compose-model-test \
    -addext 'basicConstraints=critical,CA:TRUE' -out ca.pem -keyout ca.key
  openssl req -newkey rsa:2048 -nodes -subj /CN=smoke-model -out model.csr -keyout key.pem
  printf 'subjectAltName=DNS:smoke-model\nextendedKeyUsage=serverAuth\n' >san
  openssl x509 -req -in model.csr -CA ca.pem -CAkey ca.key -CAcreateserial -days 1 -extfile san -out cert.pem
  rm ca.key
  # Compose mounts these files read-only for non-root processes. The parent is private.
  chmod 0444 ca.pem cert.pem key.pem
) >"$TMP/tls-setup.log" 2>&1
MODEL_ARGS=(-f "$ROOT/docker/test/compose-model-tls.yaml")
dc up -d --no-deps smoke-model
MODEL_CONTAINER="$(dc ps -q smoke-model)"
[ -n "$MODEL_CONTAINER" ] || fail "no TLS model"
# Recreate web as well so it resolves the new API container.
dc up -d --force-recreate --no-deps --scale worker=2 api worker gateway web
wait_healthy api worker gateway web
model_guard() {
  [ "$(dc ps -q smoke-model)" = "$MODEL_CONTAINER" ] || fail "model changed"
  [ "$(docker inspect -f '{{.RestartCount}}' "$MODEL_CONTAINER")" = 0 ] || fail "model restarted"
  docker exec "$MODEL_CONTAINER" node -e '
    const rows = require("node:fs").readFileSync("/tmp/model-count", "utf8");
    const count = token => rows.split("\n").filter(row => row === token).length;
    const valid = count("ok"), rejected = count("invalid");
    console.log("same model, no restarts; total, valid, rejected, finished 200/400/other:",
      valid + rejected, valid, rejected, count("200"), count("400"), count("other"));
    const requests = rows.replace(/^(200|400|other)\n/gm, "");
    if (process.argv[1] !== "observe" && requests !== "ok\n".repeat(Number(process.argv[1]))) process.exit(1);
  ' "$1" || fail "unexpected model traffic"
}
model_failure() {
  node "$REVIEW_HELPER" terminal "$TMP/body" >&2 || echo "terminal unavailable" >&2
  dc logs --no-color --no-log-prefix --tail 200 worker 2>/dev/null |
    node "$REVIEW_HELPER" warnings "$ORG" >&2 || echo "worker evidence incomplete" >&2
  ( model_guard observe ) || echo "model traffic evidence unavailable" >&2
}
model_grant() {
  dc exec -T postgres psql -U capybara -d capybara -tAc "
    SELECT row_to_json(g) FROM (
      SELECT version,sha512,generation,approval_scope,source,authority,review_hash,
             state,disabled_keys,retired_keys,realms,keys
      FROM capybara.extension_revision_grants WHERE plugin='openai-compatible'
        AND state IN ('approved','partially_revoked')
    ) g"
}
model_workers() {
  local ids id host ok
  ids="$(dc ps -q worker)"
  [ "$(echo "$ids" | grep -c .)" = 2 ] || fail "expected two model workers"
  for id in $ids; do
    host="$(docker inspect -f '{{.Config.Hostname}}' "$id")"
    docker exec "$id" node -e '
      const socket = require("node:tls").connect({host:"smoke-model", servername:"smoke-model", port:8080},
        () => { if (!socket.authorized) process.exit(1); socket.end(); });
      socket.setTimeout(5000, () => process.exit(1));
      socket.on("error", () => process.exit(1));
    ' || fail "worker TLS probe failed"
    ok=""
    for _ in $(seq 1 90); do
      if [ "$(psql_q "SELECT count(*) FROM capybara.extension_replica_status s
          JOIN capybara.extension_replica_isolation i USING (replica_id)
          JOIN capybara.extension_revision_grants g ON g.plugin=s.plugin AND g.sha512=s.serving_sha512
          WHERE s.plugin='openai-compatible' AND s.state='loaded' AND g.state='approved'
            AND g.generation=$1 AND s.version=g.version AND s.serving_sha256=s.sha256
            AND s.replica_id LIKE '$host-%'
            AND EXISTS (SELECT FROM jsonb_array_elements(i.placement) p
              WHERE p->>'plugin'=s.plugin AND p->>'placement'='isolated')")" = 1 ]; then ok=1; break; fi
      sleep 1
    done
    [ -n "$ok" ] || fail "isolated worker not ready on the reviewed revision"
    echo "    worker $host: verified TLS and isolated serving revision with live grant $1"
  done
}
REVIEW_HELPER="$ROOT/docker/test/compose-model-review.mjs"
PERMISSIONS=/api/v1/admin/extension-permissions/openai-compatible
# Keep post-run title and suggestion jobs off the endpoint counted by model_guard.
model_manual_title() {
  local result
  result="$(api PATCH "$BASE/conversations/$1" '{"title":"Compose Echo"}')"
  [ "${result%% *}" = 200 ] || fail "cannot name the smoke conversation"
  node "$REVIEW_HELPER" manual-title "$TMP/body" "$1" "$ORG"
}
# The only session used here belongs to the super admin of this disposable stack.
[ "$WEB" = "http://127.0.0.1:$WEB_PORT" ] || fail "unexpected test origin"
JAR="$TMP/model.cookies"
out="$(api POST /api/v1/auth/login "{\"login\":\"$ADMIN\",\"password\":\"$PW\"}")"
[ "${out%% *}" = 200 ] || fail "model test login failed"
model_grant >"$TMP/original-grant"
out="$(api GET "$PERMISSIONS/review")"
[ "${out%% *}" = 200 ] || fail "cannot read model review"
cp "$TMP/body" "$TMP/model-review"
missing="$(node "$REVIEW_HELPER" omit "$TMP/model-review" "$TMP/original-grant")"
generation="$(node -p 'JSON.parse(require("node:fs").readFileSync(process.argv[1])).generation' "$TMP/original-grant")"
[[ "$generation" =~ ^[1-9][0-9]*$ ]] || fail "invalid model generation"
model_workers "$generation"
model_guard 0
enable_model
out="$(api PATCH "$BASE/settings" '{"promptSuggestions":"off"}')"
[ "${out%% *}" = 200 ] || fail "cannot disable smoke org suggestions"
node "$REVIEW_HELPER" suggestions-off "$TMP/body"
# A real chat call without platform consent must be refused before reaching the server.
out="$(api POST "$BASE/conversations" "{\"agentId\":\"$AGENT\"}")"
[ "${out%% *}" = 201 ] || fail "negative conversation creation"
CONV="$(json_get conversation.id)"
model_manual_title "$CONV"
out="$(api POST "$BASE/conversations/$CONV/messages" '{"text":"echo:hello compose 0"}')"
[ "${out%% *}" = 202 ] || fail "negative message not accepted"
for _ in $(seq 1 60); do
  out="$(api GET "$BASE/conversations/$CONV/events?after=0")"
  [ "${out%% *}" = 200 ] || fail "negative events unavailable"
  if grep -qE '"run_(failed|finished)"' "$TMP/body"; then break; fi
  sleep 1
done
node "$REVIEW_HELPER" denied "$TMP/body" || {
  denied_status=$?
  ( model_guard observe ) 2>/dev/null || echo "negative model traffic evidence unavailable" >&2
  exit "$denied_status"
}
model_guard 0

# Keep the entire review constant. A stale review or invalid DTO must not pass this check.
out="$(api POST "$PERMISSIONS/approve" "$missing")"
[ "${out%% *}" = 409 ] || fail "missing platform confirmation did not return 409"
node "$REVIEW_HELPER" missing "$TMP/body"
model_grant >"$TMP/unchanged-grant"
cmp -s "$TMP/original-grant" "$TMP/unchanged-grant" || fail "denial changed the grant"
model_guard 0
echo "    model refused before consent, zero requests, missing platform key rejected with grant unchanged"
out="$(api GET "$PERMISSIONS/review")"
[ "${out%% *}" = 200 ] || fail "cannot refresh model review"
[ "$(node "$REVIEW_HELPER" omit "$TMP/body" "$TMP/unchanged-grant")" = "$missing" ] \
  || fail "model review changed"
confirmation="$(node "$REVIEW_HELPER" confirm "$TMP/body" "$TMP/unchanged-grant")"
hash="$(json_get review.hash)"
out="$(api POST "$PERMISSIONS/approve" "$confirmation")"
[ "${out%% *}" = 200 ] || fail "exact test route confirmation failed"
model_grant >"$TMP/confirmed-grant"
node "$REVIEW_HELPER" confirmed "$TMP/body" "$TMP/confirmed-grant" "$generation" "$hash"
# A replica status row identifies the revision, not its grant generation. Start both
# workers after the replacement commits so no old process can serve the positive arm.
old_workers="$(dc ps -q worker)"
dc up -d --no-deps --force-recreate --scale worker=2 worker
wait_healthy worker
for id in $old_workers; do
  if dc ps -q worker | grep -Fxq "$id"; then fail "old model worker still running"; fi
done
model_workers "$((generation+1))"
model_guard 0
model_turns
model_guard 4
echo "    TLS model received exactly four credential-free POSTs on /v1/chat/completions"
