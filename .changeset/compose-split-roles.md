---
"@capybara-hq/capybara": minor
"@capybara-hq/testing": patch
---

Docker Compose runs split database roles with row level security enforced by default
(`CAPYBARA_DB__MODE=split`, `CAPYBARA_DB__RLS=enforce`; closes #1175). The quickstart's `.env`
gains three generated passwords (`CAPYBARA_DB_OWNER_PASSWORD`, `CAPYBARA_DB_RUNTIME_PASSWORD`,
`CAPYBARA_DB_PROVISIONER_PASSWORD`) and needs no other step. The `db-roles` service is no longer a
profile: it runs `db-roles.sql` on every `up`, before `init`, and closes the bundled cluster's
`postgres` database to PUBLIC. The kernel roles serve as `capybara_runtime`; `init` migrates as
`capybara_owner` and gets the provisioner URL and the bundled superuser for the conversion, the
worker gets the provisioner URL, `api` and `gateway` neither. An existing single-login Compose
volume converts on its next `up` once the three passwords are in `.env`. `db-roles.sql` reruns
keep the effect relay's grants on handoff tables the provisioner owns (and on their schemas), for
disabled extensions too, and reach the PostgreSQL version check on PostgreSQL 14.
`@capybara-hq/testing` ships that `db-roles.sql`.
