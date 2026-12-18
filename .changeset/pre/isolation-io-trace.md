---
"@capybara-hq/testing": patch
---

The isolation load harness records per-call PostgreSQL borrow wait, prelude and execution, Redis
enqueue-to-reply times and per-replica RPC frame receipt, decode and write times (#1519).
