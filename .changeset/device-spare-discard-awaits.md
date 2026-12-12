---
"@capybara-hq/device": patch
---

Discarding the spare operation worker now also lets a caller wait until a spare that was still
starting has stopped writing to the state directory.
