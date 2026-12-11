---
"@capybara-hq/kernel": patch
"@capybara-hq/capybara": patch
---

An isolated `counter@1` provider now serves the admin overview's usage counters: the isolated codec
bridges `readUsageCounters` (org lane, the overview's per-source deadline, at most 128
observations) and `configured` (a probe that sees secret fields only as presence flags), beside
`report`. A custom method on an isolated counter is refused at registration with the closed code
`contract_refused`; in process, custom methods keep working. A source whose reply is invalid or
whose call fails is left out of the overview and logged, never failing the report.
