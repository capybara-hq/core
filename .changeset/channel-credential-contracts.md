---
"@capybara-hq/plugin-sdk": minor
"@capybara-hq/plugin-tools": patch
"@capybara-hq/kernel": patch
---

Declare scoped channel credentials, package channel connection schemas and review the
Lark sign-in application's tenant lookup separately. These contracts reserve request
budgets and review keys. Channels still require server full access. Isolated Lark
sign-in stays unavailable until the host can perform both reviewed exchanges.
