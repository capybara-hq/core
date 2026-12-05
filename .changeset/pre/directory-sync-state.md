---
"@capybara-hq/kernel": patch
"@capybara-hq/capybara": patch
---

Record each org's directory sync state per extension (`directory_sync_state`, RLS): when a run
started, its trigger and outcome (synced, partial, removal blocked, failed), its counts, the
kernel's reason code and the extension's message with the org's and the platform's secret config
values masked, the last success and the failures in a row. A crashed run's "running" lapses with
its lock; a run that loses its lock stops and records partial with the reason `lock_lost`, and
never overwrites a newer run's state.
`GET /api/v1/orgs/:orgId/extensions/:extension/directory` returns `{ state }` and
`GET /api/v1/admin/extensions/:name/directory/orgs` the orgs where the extension is enabled.
