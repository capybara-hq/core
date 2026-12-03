---
"@capybara-hq/kernel": patch
---

Apply PostgreSQL row-level security scope within a transaction. Standalone queries send their
scope and application statements in one round trip, and conversation and event policies read the
scope settings once per statement. Reuse a bounded set of prepared reads on scoped connections
and group related workspace reads in read-only transactions.
Each transaction reasserts its enforcement mode and scope after session resets. A connection
with missing prepared statements is discarded.
