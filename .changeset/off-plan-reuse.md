---
"@capybara-hq/kernel": patch
---

Kernel pools with `db.rls: off` (the schema default) now reuse the plans of recurring reads, with
the same bounds as scoped pools: a read is prepared on its second sighting, at most 64 per
connection, at most 4 of them longer than 4,096 characters, none over 32,768, and no wildcard
projections. `off` still sends no session setup. A session whose prepared read was deallocated is
discarded. Like the scoped modes, this needs direct PostgreSQL sessions, not a transaction-mode
pooler, which the kernel's session advisory locks already require.
