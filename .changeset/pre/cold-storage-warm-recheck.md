---
"@capybara-hq/kernel": patch
---

Recheck the required object store grant once if another replica advances the grant epoch during cold startup. Keep the original deadline and refuse changed or revoked grants.
