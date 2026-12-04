---
"@capybara-hq/capybara": patch
"@capybara-hq/kernel": patch
---

**Maintenance window required for migration 0231.** Stop the API, worker, gateway, and any
other kernel writers. Take and verify a full PostgreSQL dump before running migration and
bootstrap with the new image. Split-role deployments migrate as `capybara_owner` and retain
`capybara_runtime`, their dedicated extension logins, and enforced RLS for serving. Keep Redis
and object storage in place. Start the new roles together after init succeeds. A rollback to
the previous images requires restoring the pre-upgrade PostgreSQL dump. Follow the
[plugin effect delivery upgrade procedure](https://github.com/capybara-hq/core/blob/main/docs/deploy/upgrade.md#plugin-effect-delivery).

Record plugin effect delivery by organization and generation.
