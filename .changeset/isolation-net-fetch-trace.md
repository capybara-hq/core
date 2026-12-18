---
"@capybara-hq/kernel": patch
"@capybara-hq/testing": patch
---

Isolation diagnostics: a traced isolated call's brokered `net.fetch` now publishes its stages on
`capybara.isolation.netFetch` (policy, egress check and DNS lookups, dispatch, new or reused
upstream socket with its connect time, response headers). The isolation load harness reports them
per call as `kernelTiming.net`, with the `net.read` callbacks that deliver the body (#1519).
Diagnostics only: untraced calls allocate nothing and no behaviour changes.
