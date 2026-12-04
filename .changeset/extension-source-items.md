---
"@capybara-hq/kernel": patch
"@capybara-hq/capybara": patch
---

Org and admin extension views report `canonicalItemId` (the one live source plugin that owns the
extension's tab) and `sourceItemIds`, so the Plugins surface no longer guesses an extension's plugin.
