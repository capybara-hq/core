---
"@capybara-hq/kernel": minor
"@capybara-hq/capybara": patch
"@capybara-hq/testing": patch
---

Groundwork for automatic extension login provisioning. New config `db.mode` (`single` or `split`,
default `single`) is read by every process and checked against the mode persisted in the database
(`capybara.database_mode`, written by the one-shot transfer to split roles): a mismatch is refused,
and so is going back from split to single. Until the shared extension login goes away, split mode
goes together with `db.extensionsUrl`. New config `db.provisionerUrl` (secret) is refused in single
mode. Split roles need PostgreSQL 16 or newer: `docker/db-roles.sql`, `capybara migrate`, `init` and
serving startup refuse older servers in split mode. `db-roles.sql` creates `capybara_provisioner`
(`CREATEROLE NOINHERIT`, its own validator, password from
`capybara.bootstrap_provisioner_password` / `CAPYBARA_DB_PROVISIONER_PASSWORD`) and revokes
`CONNECT` on the database from PUBLIC with explicit grants to the Capybara roles. Migration 0238
adds `extension_db_logins` and `extension_data_purges`; `capybara secrets rewrap` also rewraps the
sealed extension database passwords.
