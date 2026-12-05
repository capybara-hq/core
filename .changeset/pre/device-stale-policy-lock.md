---
"@capybara-hq/device": patch
---

A policy.json.lock written before the current boot is now stale whatever its pid, so a pid reused
after a reboot no longer blocks `capybara-device login` and the device service.
