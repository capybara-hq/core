---
"@capybara-hq/kernel": patch
"@capybara-hq/capybara": patch
---

An isolated extension's request that `ctx.net` refuses (a private address, plain http, a redirect
on a credentialed request) now reaches the extension as a refusal (`refused`), not as a kernel
failure (`failed`). An isolated web fetch then fails as `unavailable`, a connector call keeps its
actionable error naming the refused host, a tool sees the refusal; the kernel logs the reason
with closed fields (plugin, org, host, code) as before. Any other error of the request is still a
failure.
