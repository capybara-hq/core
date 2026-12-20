---
"@capybara-hq/kernel": patch
"@capybara-hq/capybara": patch
---

Recover sandbox reservations under capacity pressure after a supervisor ends its session and Docker confirms the container is absent. Expose retained reservations in guard logs and the node budget.
