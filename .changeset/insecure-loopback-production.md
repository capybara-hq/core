---
"@capybara-hq/kernel": patch
"@capybara-hq/capybara": patch
---

`net.allowInsecureLoopback` is refused (the configuration does not load) in the official images and
with NODE_ENV=production, like `extensionPermissions.autoApprove`: it is for local development and
tests only. Wherever it loads it never applies to an isolated extension: an isolated extension's
`ctx.net` and push egress never reach loopback addresses over plain http.
