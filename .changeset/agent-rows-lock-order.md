---
"@capybara-hq/kernel": patch
---

Place agent rows in the global lock order (after the permission authority locks, before the tree root): an org agent dispatch now locks both agent rows `FOR SHARE` in its transaction's ordered prelude instead of after the parent conversation and run rows.
