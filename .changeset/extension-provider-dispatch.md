---
"@capybara-hq/kernel": patch
---

Wait for extension grant confirmation before calling asynchronous provider methods, including methods
implemented as plain functions that return a promise. Keep refusing dispatch when permission cannot
be confirmed.
