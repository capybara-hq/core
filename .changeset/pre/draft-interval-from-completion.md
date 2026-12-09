---
"@capybara-hq/kernel": patch
"@capybara-hq/capybara": patch
---

A channel's streaming draft and progress card count the edit interval from the completion of the
previous send or edit, so the platform receives consecutive edits at least the interval apart.
