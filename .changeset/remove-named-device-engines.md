---
"@capybara-hq/kernel": minor
"@capybara-hq/plugin-sdk": minor
"@capybara-hq/capybara": patch
---

Breaking change for operators: the kernel refuses to start with `net.deviceEngines` set.
Remove it, `CAPYBARA_NET__DEVICE_ENGINES` and `CAPYBARA_NET__DEVICE_ENGINES__*` before upgrading.
Catalog 21 removes `ctx.net.deviceEngine` and refuses revisions declaring `permissions.net.deviceEngine`
even under full access. Upgrade device-docker to a revision using the kernel broker.
