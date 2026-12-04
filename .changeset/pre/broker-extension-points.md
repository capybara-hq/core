---
"@capybara-hq/plugin-sdk": minor
"@capybara-hq/kernel": minor
"@capybara-hq/plugin-tools": patch
"@capybara-hq/testing": patch
---

Remove the unused configuration and secret-store extension points and direct provider lookup from the extension context. The kernel consumes extension points through its service APIs. Manifest dependencies control lifecycle ordering.
