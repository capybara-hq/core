---
"@capybara-hq/kernel": patch
"@capybara-hq/capybara": patch
---

`marketplaces.allowInsecureLoopback` and `tools.oauthAllowInsecureLoopback` are refused in the
official images and with NODE_ENV=production, like `net.allowInsecureLoopback`. The private
endpoint diagnosis counts `net.allowInsecureLoopback` only for an extension known to run
in-process, so it never reports ok what an isolated extension is refused.
