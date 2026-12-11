---
"@capybara-hq/kernel": patch
"@capybara-hq/testing": patch
---

isolation-load gains the `capacity` ramp profile (plan 2.7a) and drops the declared `full` profile; the kernel's preflight diagnostics report the time spent in the grant check.
