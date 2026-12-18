---
"@capybara-hq/kernel": patch
"@capybara-hq/capybara": patch
---

Reduce the per-request cost of pooled extension HTTP egress (`ctx.net.fetch`) without changing its checks: one Response per request, no per-request dispatcher Proxy, wait stats read only when the pool is busy, remembered address checks and fingerprints of the plugin's own credential headers, and one linked signal per request.

Count extension egress bytes for `capybara.extension.net.bytes` in-process and report them when the metric is collected, and add a response's received bytes once its body ends: org usage still counts every chunk as it arrives.
