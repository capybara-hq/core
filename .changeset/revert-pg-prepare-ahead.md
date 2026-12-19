---
"@capybara-hq/kernel": patch
"@capybara-hq/testing": patch
---

The isolated PostgreSQL multiplexer no longer prepares a released backend ahead for its
connection: every borrow runs its prelude (`DISCARD ALL` and the org scope) on its own path again,
as before #2328. The paired 500-member round showed no gain and a regression (the extra prelude
per call, few cold borrows prepared). Borrow traces and the load harness drop the prepare-ahead
fields with it.
