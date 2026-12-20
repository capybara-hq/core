---
"@capybara-hq/kernel": patch
"@capybara-hq/capybara": patch
---

Route Docker device work through the kernel transport under the device lease. The kernel checks the
deployment configuration, requires runsc for isolated work and checks the live host.no-isolation
grant for device-only work. Each replica verifies the instance against its recorded CPU, memory and
disk limits. Migration 0300 retains the separate workspace quota across instance replacement.
