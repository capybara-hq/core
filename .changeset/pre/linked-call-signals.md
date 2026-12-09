---
"@capybara-hq/kernel": patch
---

Isolated calls, their broker callbacks and serving ctx.net requests follow long-lived grant, lane and pool signals through plain listeners that end with the call, instead of AbortSignal.any composites whose weak references and finalizers lengthened major collections and blocked the event loop after them.
