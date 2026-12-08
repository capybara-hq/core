---
"@capybara-hq/kernel": patch
"@capybara-hq/capybara": patch
---

A `ctx.net` request made after a revocation unloaded the extension instance now gets the
revocation's `NetDeniedError` (or "ctx is closed") instead of a bare AbortError.
