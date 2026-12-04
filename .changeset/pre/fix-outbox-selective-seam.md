---
"@capybara-hq/kernel": patch
---

Keep selective `OUTBOX_DISPATCH_FAILS` test seams scoped to matching queues so other queues in the same outbox relay pass are still delivered.
