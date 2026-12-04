---
"@capybara-hq/plugin-sdk": minor
"@capybara-hq/kernel": minor
"@capybara-hq/plugin-tools": minor
"@capybara-hq/capybara": patch
---

Execution-realm and provenance primitives for permission review: the permission catalog says
where each family runs (`PERMISSION_REALM_FIT`) and which extension points run isolated
(`ISOLATED_EXTENSION_POINTS`); the kernel computes the execution decision (isolated, or full
access per server, browser and device realm with its forcing keys and `host.no-isolation`),
normalizes and classifies publisher evidence for any GitHub Actions publisher, and hashes the
reviewed display. `capybara-plugin check` lints manifests on the shared catalog and prints where a
plugin would run. The `config-source` and `secret-store` points leave the catalog's custodian list.
