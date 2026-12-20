---
"@capybara-hq/kernel": minor
"@capybara-hq/capybara": patch
---

Enforce PostgreSQL row-level security by default. Use a restricted serving role and a separate migration owner. Serving roles cannot own kernel tables or belong to a role that owns them.
