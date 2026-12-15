---
"@capybara-hq/kernel": patch
"@capybara-hq/capybara": patch
---

Add the one-shot `capybara devices withdraw-dated-directories` command for the
protocol 10 maintenance window. Follow the device cutover runbook. Drain protocol 9
work and host services, isolate all writers and producers, then require a signed
inventory and exclusive deployment reservation. Keep traffic closed until independent
checks confirm zero outstanding decisions in every organization.
