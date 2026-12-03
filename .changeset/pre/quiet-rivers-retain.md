---
"@capybara-hq/kernel": minor
---

Add opt-in retention for conversations, audit records and standalone usage, and process recoverable conversation deletion through bounded purge jobs. Keep settled budget totals independent of retention.

The retention migration (0217) builds indexes on `audit_events`, `model_usage` and `conversations`.
These builds block writes to the affected tables for the duration of the build transaction.
