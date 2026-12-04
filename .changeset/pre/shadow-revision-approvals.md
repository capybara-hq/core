---
"@capybara-hq/capybara": patch
"@capybara-hq/kernel": minor
---

Shadow revision approvals: each installed revision is resolved against its own revision grant and
the enforcing start gate is computed and logged, while the legacy permission snapshots keep
governing admission (nothing is refused). Package archives now record their sha512 at ingest, and
a worker job backfills packages stored earlier. Promotion records a continuity grant under the
grant store's rules.
