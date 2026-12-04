---
"@capybara-hq/kernel": patch
"@capybara-hq/capybara": patch
---

Record each org's directory sync state per extension (`directory_sync_state`, RLS): when a run
started, its trigger and outcome (synced, partial, removal blocked, failed), its counts, the
kernel's reason code and the extension's message with the org's secret config values masked, the
last success and the failures in a row. A crashed run's "running" lapses with its lock.
