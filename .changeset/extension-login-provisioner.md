---
"@capybara-hq/kernel": minor
"@capybara-hq/capybara": patch
---

Provisioner operations for automatic extension logins (not wired up yet): through the non-superuser
`capybara_provisioner` (PostgreSQL 16+), the kernel can create or verify an extension's login
(marker, restricted attributes, connection limit and role defaults re-asserted on every run, a
client-side SCRAM verifier), its schema and the append-only handoff table the provisioner owns,
disable a login and end its sessions, and purge a login and its data once owed handoff rows have
settled. `db-roles.sql` now also gives the provisioner `CONNECT` with grant option (it grants
`CONNECT` to each login it creates and revokes it on purge) and `SET` on `temp_file_limit`, which
needs a superuser bootstrap administrator, and validates both. Reruns no longer grant `CONNECT` to
dedicated extension logins the provisioner administers.
