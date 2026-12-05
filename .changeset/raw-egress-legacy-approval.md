---
"@capybara-hq/kernel": patch
"@capybara-hq/plugin-tools": patch
"@capybara-hq/capybara": patch
---

Accept `permissions.fullAccess.rawEgress` in extension packages and legacy approval. The approved
snapshot records it with its purpose as one sensitive, blocking key (`raw_egress`, its own
"fullAccess" review group), `capybara extensions review` / `approve` print it with the purpose, and
the execution decision forces the server realm into full access with it. `capybara-plugin pack`
and `check` accept it with a purpose.
