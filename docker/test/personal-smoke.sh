#!/bin/sh
# Offline. Only the fixed "compose config" call below reaches a real Docker CLI.
set -eu
cd "$(dirname "$0")/../.."
umask 077
unset CAPYBARA_DIRECT_CHAT
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
home=$tmp/home
root=$tmp/archive
mkdir "$home" "$root" "$tmp/bin"
node docker/test/personal-fixture.mjs "$home" "$root"
. "$home/digest.env"
export PERSONAL_ID=00000000-0000-4000-8000-000000000000
docker compose --env-file /dev/null -p capybara-personal -f "$root/docker/compose.personal.yaml" config --format json >"$home/model"
node docker/test/personal-model.mjs "$home/model" "$home/inspect"
(cd "$root" && perl "$OLDPWD/docker/test/personal-checks.pl" "$home/model" "$home/inspect")
for tool in docker curl openssl uuidgen git; do
  cp docker/test/personal-mock.pl "$tmp/bin/$tool"
  chmod 700 "$tmp/bin/$tool"
done
cd "$root"
export PATH="$tmp/bin:$PATH" HOME="$home"
unset FAULT DOCKER_HOST DOCKER_CONTEXT PERSONAL_START_TIMEOUT
state=$home/.capybara-personal
launch() { ./docker/personal.sh "$@" >>"$home/output" 2>&1; }
refuse() {
  if (export FAULT=$1; launch); then echo "Did not refuse $1" >&2; exit 1; fi
  test ! -e "$state.lock"
}
(export PERSONAL_START_TIMEOUT=1; refuse timeout)
test -e "$home/waiting"
grep -q "timed out" "$home/output"
for fault in remote version identity signature; do refuse "$fault"; done
mkdir .git
refuse revision
rmdir .git
cp docker/db-roles.sql "$home/original"
echo '-- tampered' >>docker/db-roles.sql
refuse tampered
mv "$home/original" docker/db-roles.sql
test ! -e "$state"
# A failed second key must leave a fresh launch possible.
for fault in provision provision-interrupt; do
  refuse "$fault"
  test -f "$home/keygen-failed"
  rm "$home/keygen-failed"
  test ! -e "$state"
  test ! -e "$home/up"
  test -z "$(find "$home" -name '.capybara-personal.new-*' -print)"
done
# Resume a partial first create without replacing any existing private file.
refuse partial
test -f "$state/pending"
test ! -e "$state/started"
cp "$state/fingerprint" "$home/fingerprint"
# Run from an archive without Git metadata.
launch || { tail -1 "$home/output"; exit 1; }
test -f "$state/started"
test ! -e "$state/pending"
cmp "$state/fingerprint" "$home/fingerprint"
cp -R "$state" "$home/snapshot"
launch
for fault in engine foreign missing command shared substituted; do refuse "$fault"; done
test ! -e "$home/stopped"
if grep -q synthetic-private-value "$home/log" "$home/output" "$home/model"; then exit 1; fi
: >"$home/log"
(export FAULT=offline; launch stop)
test -e "$home/stopped"
if grep -Eq 'curl|verify-blob|volume rm|container rm' "$home/log"; then exit 1; fi
launch
diff -qr "$state" "$home/snapshot"
grep -q "volume rm capybara-personal_store-api-control" "$home/log"
if grep -Eq 'volume rm .*data|synthetic-private-value' "$home/log" "$home/output" "$home/model"; then exit 1; fi
launch stop
(export CAPYBARA_DIRECT_CHAT=true; refuse other-env; refuse invalid-old)
(export CAPYBARA_DIRECT_CHAT=yes; refuse invalid-flag)
test -e "$home/stopped"
(export CAPYBARA_DIRECT_CHAT=true; launch) || { tail -1 "$home/output"; exit 1; }
test "$(cat "$home/direct")" = true
(export CAPYBARA_DIRECT_CHAT=false; refuse running)
tail -1 "$home/output" | grep -q 'personal.sh stop'
test ! -e "$home/stopped"
launch stop
launch
test "$(cat "$home/direct")" = false
diff -qr "$state" "$home/snapshot"
if grep -Eq 'volume rm .*data' "$home/log"; then exit 1; fi
launch stop
refuse interrupt
test -f "$home/interrupted"
test -e "$home/stopped"
refuse unstarted
test -e "$home/stopped"
refuse web
test -e "$home/stopped"
chmod 644 "$state/master-key"
refuse permissions
chmod 600 "$state/master-key"
mv "$state/master-key" "$home/lost"
refuse incomplete
test ! -e "$state/master-key"
mv "$home/lost" "$state/master-key"
mv "$state" "$home/orphan"
refuse orphan
test ! -e "$state"
echo 'personal smoke passed'
