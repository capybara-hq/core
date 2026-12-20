---
"@capybara-hq/kernel": patch
"@capybara-hq/capybara": patch
---

Refresh valid permission leases' synchronous confirmation timestamp when a grant-epoch poll observes the epoch unchanged, so synchronous provider calls (`TriggerSource.events`, `PushProvider.apps`, `WebFetch.configured`) are not refused during an unrelated grant-epoch bump's revalidation read after >5 s of quiet operation while keeping the 5 s revocation bound intact.
