---
"@capybara-hq/capybara": patch
---

Stop each revoked client plugin immediately, even when another plugin has already
triggered a page reload. Repeated notifications request only one reload.
