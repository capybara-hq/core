---
"@capybara-hq/kernel": patch
---

Allow a suspended local device to confirm the stop of the previous host service during an upgrade.
The worker no longer has to wake the device before the approved replacement can start.
