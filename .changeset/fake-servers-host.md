---
"@capybara-hq/testing": patch
---

The fake model, channel and MCP servers take a `host` to listen on (default 127.0.0.1). The
isolation load harness runs its fakes on the isolation Engine's bridge gateway, since an isolated
extension never reaches loopback.
