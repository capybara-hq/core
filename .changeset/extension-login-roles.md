---
"@capybara-hq/kernel": minor
"@capybara-hq/capybara": patch
"@capybara-hq/testing": patch
---

Groundwork for automatic extension login provisioning. New config `db.mode` (`single` or `split`,
default `single`) is read by every process and checked against the mode persisted in the database
(`capybara.database_mode`, written by the one-shot transfer to split roles): a mismatch is refused,
and so is going back from split to single. Until the shared extension login goes away, split mode
goes together with `db.extensionsUrl`. An existing deployment with dedicated extension logins must
set `db.mode: split` and run its first `capybara migrate` after upgrading with
`db.extensionProvisioningUrl`, which writes the marker. New config `db.provisionerUrl` (secret) is
refused in single mode. Split extension logins need PostgreSQL 16 or newer: `capybara migrate`,
`init` and serving startup refuse split mode on older servers. On PostgreSQL 16+ `db-roles.sql`
creates `capybara_provisioner` (`CREATEROLE NOINHERIT`, its own validator, password from
`capybara.bootstrap_provisioner_password` / `CAPYBARA_DB_PROVISIONER_PASSWORD`); on 15 it keeps
preparing only the owner, runtime and extension logins and refuses a provisioner. It revokes
`CONNECT` on the database from PUBLIC with explicit grants to the Capybara roles, and gives the
runtime login SELECT only on `capybara.database_mode`. Migration 0239
adds `extension_db_logins` and `extension_data_purges`; `capybara secrets rewrap` also rewraps the
sealed extension database passwords.
