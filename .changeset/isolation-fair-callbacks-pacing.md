---
"@capybara-hq/kernel": patch
---

Isolated extensions: each principal holds `extensionHost.capacity.callbacksPerPrincipal` brokered
callback permits (new hot, platform-only field, default 8) per extension and replica at any
event-loop utilization. It may borrow beyond them while no other principal waits and that many of
the extension's callbacks stay free; stream reads take no permit, and a released callback goes to
the next waiting principal in turn. While the replica is saturated, the dominant principal's unary
starts are spread evenly over each window on virtual time at about its recent rate, and other
principals start at once; pacing waits are counted as `cap=paced` (#1519).
