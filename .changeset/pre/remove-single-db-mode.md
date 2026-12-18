---
"@capybara-hq/kernel": patch
"@capybara-hq/capybara": patch
"@capybara-hq/testing": patch
---

Breaking: single-login database mode is removed. Every deployment runs split database roles on
PostgreSQL 16 or newer; `db.mode` and `db.extensionProvisioningUrl` are gone (the config refuses
them), and so are the conversion from one login to split roles, the `capybara.database_mode`
marker (dropped by migration 0288) and the `extension.db_login_unavailable` error. There is no
upgrade path: a database that still runs one login must be reset and reinstalled with split roles
(docs/deploy/upgrade.md). The testing helpers `testDbModeConfig` / `testDbModeEnv` are renamed
`testDbRolesConfig` / `testDbRolesEnv`, and `startTestKernel` always prepares split roles (#1519).
