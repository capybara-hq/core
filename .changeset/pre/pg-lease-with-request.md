---
"@capybara-hq/kernel": patch
---

Isolated extensions: the kernel sends an invocation's first PostgreSQL lease token with its request
frame for a revision that declares tables, saving the child's `db.lease` round trip on a warm call.
The token keeps the same single use, lifetime and binding to the invocation, its lane, org and grant.
