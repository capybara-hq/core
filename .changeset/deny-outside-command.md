---
"@capybara-hq/kernel": patch
---

Fix an internal error when an owner denies or approves a command that also asks to enable
outside-sandbox access. Denying the command leaves the device setting unchanged.
