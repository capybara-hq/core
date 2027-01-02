---
"@capybara-hq/kernel": patch
"@capybara-hq/capybara": patch
---

Exclude already `stopping` or `stopped` bindings before taking `FOR UPDATE` in `stopTreeBinding`, preventing a lock-order deadlock (`40P01`) when `tree_ended` mirroring runs concurrently with restart settlement.
