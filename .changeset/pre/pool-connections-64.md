---
"@capybara-hq/kernel": patch
"@capybara-hq/capybara": patch
---

Raise the default `net.maxConnectionsPerOrigin` from 32 to 64: at 32 concurrent provider streams to one origin, a request could wait for a pooled connection while the previous stream released its own.
