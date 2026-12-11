---
"@capybara-hq/kernel": patch
---

Isolated `ctx.net` calls read their org's network policy from a per-replica cache keyed by the grant epoch instead of querying PostgreSQL on every call. A change to an org's network allowances advances the grant epoch (migration 0261), so every replica serves the new policy within the 5 s revocation bound, and no cached answer is used at a stale or unknown epoch. New counter `capybara.isolation.network_policy_reads`.
