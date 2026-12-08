---
"@capybara-hq/kernel": patch
---

Prepare and validate configuration once per version in each isolated extension lane. Callbacks
reuse an invocation-local copy, and lanes discard superseded versions when their calls finish.
