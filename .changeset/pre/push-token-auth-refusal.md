---
"@capybara-hq/kernel": patch
"@capybara-hq/capybara": patch
---

A push delivery answered 401 or 403, or classified as an auth failure, drops the derived provider
token it used, so the next delivery signs or exchanges a new one.
