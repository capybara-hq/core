---
"@capybara-hq/plugin-sdk": patch
"@capybara-hq/kernel": patch
"@capybara-hq/capybara": patch
---

The text checks of a plugin package read each file in one pass. A setup guide with more than 1000 emphasis markers without a blank line is refused.
