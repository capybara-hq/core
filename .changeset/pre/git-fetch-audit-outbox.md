---
"@capybara-hq/kernel": patch
"@capybara-hq/capybara": patch
---

A run's `git.fetch` audit summaries are owed through the outbox in its terminal transaction (the
`git-fetch-audit` maintenance job) instead of written after the commit, so a crash after the run
ends no longer loses them; a redelivered job writes no second summary.
