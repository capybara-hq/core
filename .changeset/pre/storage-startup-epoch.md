---
"@capybara-hq/kernel": patch
---

Recheck a required object store's grant when a sibling publishes during startup validation. A second epoch change or a revoked grant still blocks startup.
