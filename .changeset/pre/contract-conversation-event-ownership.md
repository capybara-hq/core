---
"@capybara-hq/kernel": patch
---

Require an owning organization on every conversation event after the previous release's backfill
finishes. Validate the conversation ownership foreign key, retire the backfill worker, and remove
the unused connector tool declaration-policy column.
