---
"@capybara-hq/plugin-sdk": minor
"@capybara-hq/kernel": minor
"@capybara-hq/capybara": patch
---

Await dial-in close notifications after releasing the connection lease. Providers must return
a promise from onClose. Tool handlers must await requestSiteAccess before returning or throwing
so the kernel can record the report on the live call.
