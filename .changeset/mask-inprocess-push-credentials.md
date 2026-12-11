---
"@capybara-hq/kernel": patch
"@capybara-hq/capybara": patch
---

An in-process push provider with reviewed push endpoints no longer reads their credentials:
`ctx.config` and its setup checks omit the secret fields the endpoints take credentials from.
