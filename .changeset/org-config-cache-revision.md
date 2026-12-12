---
"@capybara-hq/kernel": patch
---

Check the current organization configuration revision before using cached credentials and read capacity limits directly from PostgreSQL. A lost cache invalidation no longer keeps withdrawn settings in use for new lookups.
