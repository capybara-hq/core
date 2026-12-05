---
"@capybara-hq/plugin-tools": patch
"@capybara-hq/device": patch
"@capybara-hq/kernel": patch
"@capybara-hq/capybara": patch
---

Before a package has a stable version, `capybara-plugin release` publishes prereleases under the
npm dist-tag `latest` (then `next` once a stable exists), so an install without a version gets the
newest release candidate. The device upgrade hints no longer name `@next`.
