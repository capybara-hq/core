---
"@capybara-hq/kernel": patch
---

Recheck the required object store's grant when a sibling starts concurrently. Refuse changed or revoked grants and identify the failed readiness check in startup errors and logs.
