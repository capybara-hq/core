---
"@capybara-hq/kernel": patch
---

Release the sandbox lock when the idle sweep fails to count active streams so other workers can use the device again.
