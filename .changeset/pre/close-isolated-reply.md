---
"@capybara-hq/kernel": patch
"@capybara-hq/capybara": patch
---

Report an unknown outcome promptly when a device reply arrives after dispatch permission changes. This avoids waiting for the full request timeout during service cleanup.
