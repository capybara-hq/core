#!/usr/bin/env bash
# TEST ONLY. Creates the Secrets and ConfigMaps the test stack and the chart need, with random
# values, in namespace $NS (default capybara). Needs kubectl (pointed at the test cluster) and
# openssl. Passwords are hex (they go into URLs). Re-running replaces nothing: delete first.
set -euo pipefail
NS="${NS:-capybara}"
here="$(cd "$(dirname "$0")" && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
k() { kubectl -n "$NS" "$@"; }

kubectl get namespace "$NS" >/dev/null 2>&1 || kubectl create namespace "$NS"

# Self-signed CA and a PostgreSQL server certificate for the service names.
openssl req -x509 -newkey rsa:2048 -nodes -days 30 -subj "/CN=capybara-test-ca" \
  -keyout "$tmp/ca.key" -out "$tmp/ca.crt" 2>/dev/null
openssl req -newkey rsa:2048 -nodes -subj "/CN=postgres" -keyout "$tmp/server.key" \
  -out "$tmp/server.csr" 2>/dev/null
printf 'subjectAltName=DNS:postgres,DNS:postgres.%s,DNS:postgres.%s.svc\n' "$NS" "$NS" >"$tmp/san.ext"
openssl x509 -req -in "$tmp/server.csr" -CA "$tmp/ca.crt" -CAkey "$tmp/ca.key" -CAcreateserial \
  -days 30 -extfile "$tmp/san.ext" -out "$tmp/server.crt" 2>/dev/null
k create secret generic postgres-tls \
  --from-file=server.crt="$tmp/server.crt" --from-file=server.key="$tmp/server.key" \
  --from-file=ca.crt="$tmp/ca.crt"
k create configmap postgres-ca --from-file=ca.crt="$tmp/ca.crt"

hex() { openssl rand -hex 24; }
admin=$(hex) owner=$(hex) runtime=$(hex) prov=$(hex) s3key=$(hex) s3secret=$(hex)
k create secret generic capybara-postgres-admin --from-literal=password="$admin"
k create secret generic capybara-postgres-roles \
  --from-literal=owner="$owner" --from-literal=runtime="$runtime" --from-literal=provisioner="$prov"
k create configmap capybara-db-roles --from-file=db-roles.sql="$here/../../db-roles.sql"

ssl='?sslmode=verify-full&sslrootcert=/etc/capybara/tls/postgres/ca.crt'
base="@postgres:5432/capybara$ssl"
k create secret generic capybara-db \
  --from-literal=url="postgres://capybara_runtime:$runtime$base" \
  --from-literal=provisioner-url="postgres://capybara_provisioner:$prov$base" \
  --from-literal=migration-url="postgres://capybara_owner:$owner$base"
k create secret generic capybara-redis --from-literal=url="redis://valkey:6379"
k create secret generic capybara-master-key --from-literal=master-key="$(openssl rand -base64 32)"
k create secret generic capybara-admin --from-literal=password="$(hex)"
k create secret generic capybara-s3 --from-literal=access-key="$s3key" --from-literal=secret-key="$s3secret"
cat >"$tmp/s3.json" <<JSON
{"identities":[{"name":"capybara","credentials":[{"accessKey":"$s3key","secretKey":"$s3secret"}],
 "actions":["Admin","Read","List","Tagging","Write"]}]}
JSON
k create secret generic capybara-s3-config --from-file=s3.json="$tmp/s3.json"
echo "created; admin password: kubectl -n $NS get secret capybara-admin -o jsonpath='{.data.password}' | base64 -d"
