---
"@capybara-hq/kernel": patch
"@capybara-hq/testing": patch
---

PostgreSQL connection traces: a cancel request is no longer traced as a closed connection, the
docs list what `closed` covers, and the load harness counts no lease wait for a child that leased
before connecting (#1519).
