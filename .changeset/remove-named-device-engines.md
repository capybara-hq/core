---
"@capybara-hq/kernel": minor
"@capybara-hq/plugin-sdk": minor
"@capybara-hq/capybara": patch
---

Remove ctx.net.deviceEngine, permissions.net.deviceEngine and net.deviceEngines. Remove legacy settings and update device-docker to a release with no named Engine declaration before upgrading. Catalog 20 refuses stored revisions with this permission even under full access. Remove CAPYBARA_NET__DEVICE_ENGINES and its nested variables before startup. Docker and E2B use the reviewed host brokers.
