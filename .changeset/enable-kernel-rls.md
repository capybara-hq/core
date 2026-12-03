---
"@capybara-hq/kernel": patch
"@capybara-hq/testing": patch
---

Enable and force row-level security on kernel tables with an org ID. Enforce mode now requires the
owner migration and a restricted runtime login at startup. Set enforce explicitly after preparing
split database roles. The test harness applies the same activation migration used in production.
