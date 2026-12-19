---
"@capybara-hq/kernel": patch
---

Kernel pools with `db.rls: off` (the schema default) now reuse the plans of recurring reads, with
the same bounds as scoped pools: a read is prepared on its second sighting, at most 64 per
connection, at most 4 of them longer than 4,096 characters, none over 32,768, and no wildcard
projections. `off` still sends no session setup. A session whose prepared read was deallocated is
discarded, as is a session whose named read fails for any other reason (such as a result type a
migration changed under it). Like the scoped modes, `off` now needs session-capable PostgreSQL
connections: a transaction-mode pooler (PgBouncer `pool_mode = transaction`) is unsupported in every
`db.rls` mode.
