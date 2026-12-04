---
"@capybara-hq/kernel": patch
---

Retire the old extension enablement column and plugin scope failure table after the rc.166 data conversion.
Migration 0232 allows a rolling upgrade from rc.166 and guards against unconverted legacy writes.
See the [plugin schema contract instructions](https://github.com/capybara-hq/core/blob/main/docs/deploy/upgrade.md#plugin-schema-contract).
