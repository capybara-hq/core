---
"@capybara-hq/plugin-sdk": patch
"@capybara-hq/kernel": patch
---

Validate command and goal observations from existing local sessions. Target providers must
explicitly opt into each read method and return its immutable observation unchanged.
