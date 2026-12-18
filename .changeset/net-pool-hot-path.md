---
"@capybara-hq/kernel": patch
"@capybara-hq/capybara": patch
---

Reduce the per-request cost of pooled extension HTTP egress (`ctx.net.fetch`) without changing its checks: one Response per request, no per-request dispatcher Proxy, wait stats read only when the pool is busy, remembered address checks and credential fingerprints, and one linked signal per request.
