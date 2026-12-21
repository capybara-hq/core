---
"@capybara-hq/kernel": patch
---

Allow Kubernetes device reset and erasure to finish after a crash before the replacement workspace was reserved. The kernel verifies the device and allocation history under lock before skipping remote cleanup.
