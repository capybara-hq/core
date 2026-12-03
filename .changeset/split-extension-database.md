---
"@capybara-hq/kernel": minor
"@capybara-hq/capybara": patch
---

Use the configured extension login for plugin migrations, journal reads and scoped runtime pools.
The one-shot migrator transfers known plugin schemas to that login without rewriting their journals.
