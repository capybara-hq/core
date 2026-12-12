---
"@capybara-hq/device": patch
---

The macOS sandbox self-check no longer starts a spare operation worker, so it answers only once
nothing of it still writes in the state directory.
