---
"@capybara-hq/kernel": patch
"@capybara-hq/testing": patch
---

Exercise kernel row-level security in disposable integration databases through the split database
identities and bind org scope at the application entry points covered by the enforced tests.

Determine split-role migration ownership from the kernel schema in the current database. Before
the schema exists, the migration preflight admits a login with database-level `CREATE`, even if
another database on the cluster already uses `capybara_owner`. Once a split-role schema exists,
the migration login must own it.
