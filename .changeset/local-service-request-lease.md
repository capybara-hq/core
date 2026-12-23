---
"@capybara-hq/kernel": patch
---

Keep long service requests on isolated local devices from timing out when the lane startup
budget expires after the lane is ready. The original request deadline still applies.
