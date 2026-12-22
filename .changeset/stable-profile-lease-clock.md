---
"@capybara-hq/kernel": patch
---

Keep the deployment profile lease on its original clocks and timers across renewals so replacing global timers cannot cause a spurious shutdown.
