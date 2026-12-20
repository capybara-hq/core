---
"@capybara-hq/kernel": patch
"@capybara-hq/capybara": patch
---

Commit device file resets with their audit record so a crash before queue delivery cannot lose the wipe. Replaying a completed reset leaves replacement files intact.
