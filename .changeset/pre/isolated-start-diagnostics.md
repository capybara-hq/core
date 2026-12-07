---
"@capybara-hq/kernel": patch
---

A failed isolated lane start is logged at most once a minute per plugin, names the organization of
an org lane, and summarizes a thrown non-Error value too. The `ctx.db` handle kept by setup is a
Kysely instance and can be inspected or logged outside a call.
