---
"@capybara-hq/kernel": patch
---

Isolated extensions: when a replica's event loop is saturated, brokered callbacks are rate limited and split fairly between principals (`extensionHost.capacity.callbackLoopTargetPercent`, default 60). One principal can hold at most three quarters of an org's preflight slots.
