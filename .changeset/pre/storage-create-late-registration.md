---
"@capybara-hq/kernel": patch
"@capybara-hq/capybara": patch
---

Personal storage: when the database answers slowly just before a multipart upload starts, the upload now checks its permission again for up to five seconds instead of failing. Nothing is sent until a check answers in time, and a refusal or a policy change still stops the upload at once.
