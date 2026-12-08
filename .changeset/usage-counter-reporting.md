---
"@capybara-hq/plugin-sdk": patch
"@capybara-hq/capybara": patch
"@capybara-hq/kernel": patch
"@capybara-hq/testing": patch
"@capybara-hq/plugin-tools": patch
---

Add the opt-in counter usage reporting contract and an organization-scoped report for super admins. Extension counters are reported separately from platform billing totals.

Add counter reporting and trusted-placement fixtures for tests and recognize the point’s org-bound config in plugin checks.
