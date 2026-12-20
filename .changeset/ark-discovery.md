---
"@capybara-hq/plugin-sdk": minor
"@capybara-hq/kernel": patch
"@capybara-hq/capybara": patch
---

Allow Ark providers to discover endpoints through a reviewed ListEndpoints operation during
model listing and deployment checks. The kernel owns signing and returns only discovery fields
or a fixed failure reason.
