---
"@capybara-hq/kernel": patch
"@capybara-hq/capybara": patch
---

Personal storage: when a revocation check answers slowly, the cleanup of an unfinished multipart upload now checks again within its five seconds instead of giving up and leaving the upload in the store. A refusal still stops it at once, and the abort request is still sent at most once.
