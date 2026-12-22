---
"@capybara-hq/kernel": patch
---

Allow isolated local devices to accept Browser service requests with a 90-second timeout. Reject request timeouts over the device's ten-minute limit before dispatch and report an actionable error.
