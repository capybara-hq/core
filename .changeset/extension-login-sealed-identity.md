---
"@capybara-hq/kernel": minor
"@capybara-hq/testing": minor
"@capybara-hq/capybara": patch
---

Split database mode keeps extension passwords sealed in PostgreSQL instead of operator files.
`db.mode: split` alone declares split mode: `db.extensionsUrl`, `db.extensionCredentialsDir` and
the shared `capybara_extensions` login are removed (`db-roles.sql` no longer creates it or takes
`capybara.bootstrap_extensions_password` / `CAPYBARA_DB_EXTENSIONS_PASSWORD`). Each extension
connects as its derived `cap_ext_…` login on the host, port, database and parameters of `db.url`,
with the password of its `ready` row in `extension_db_logins`, sealed under the master keyring and
bound to the extension, login and revision (`capybara secrets rewrap` covers it). An extension
without a ready row is refused with `extension.db_login_not_ready`, never another login. Pools
follow a rotation through the `extension-db-login-changed` hint, or on `28P01` retry once with the
current then the pending password. In split mode isolated extensions are refused
(`isolated_auth`) until the isolated gate authenticates for them. `@capybara-hq/testing` provisions
test logins as sealed rows (`prepareRlsTestDb(db, inspect, { masterKey })`, `TEST_MASTER_KEY`).
