---
"@capybara-hq/kernel": patch
"@capybara-hq/capybara": patch
---

Revoking `push-provider@1` now also refuses an in-process revision's brokered callbacks (`brokered.apps`, `template`, `classify`), including when `brokered` is a class instance.
