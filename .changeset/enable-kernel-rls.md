---
"@capybara-hq/kernel": patch
"@capybara-hq/testing": patch
---

Migration 0226 enables and forces row-level security on kernel tables with an org ID during
the normal upgrade, including Compose init. Stop API, worker, and gateway replicas before
running the upgrade. A non-superuser schema owner can still serve requests with
`db.rls=off` or `scoped`, which admit every row.

For backups taken as an owner subject to RLS, use `pg_dump --enable-row-security`. A
superuser or a role with `BYPASSRLS` and the required grants can take a full dump and
restore data through `COPY FROM`. For a restore as a role subject to RLS, use an
`--inserts` dump and enable row security during restore.

After upgrading, configure separate database roles and set `db.rls=enforce` explicitly.
The expected schema owner defaults to `capybara_owner` and is configurable with
`db.rlsOwnerRole`. Enforce startup checks the serving login and the installed policies.
