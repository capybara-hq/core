---
"@capybara-hq/kernel": patch
---

Isolated extensions: one principal may hold at most `extensionHost.capacity.callbacksPerPrincipal`
brokered callbacks (new hot, platform-only field, default 8) per extension and replica at any
event-loop utilization, and a released callback goes to the next waiting principal in turn. While
the replica is saturated, the dominant principal's unary starts are spread evenly over each
window at about its recent rate, and other principals start at once (#1519).
