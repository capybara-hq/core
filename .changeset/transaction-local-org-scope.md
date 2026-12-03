---
"@capybara-hq/kernel": patch
---

Apply PostgreSQL row-level security scope within a transaction. Standalone queries send their
scope and application statements in one round trip, and conversation and event policies read the
scope settings once per statement. Group related workspace reads in read-only transactions.
