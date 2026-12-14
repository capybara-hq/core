---
"@capybara-hq/kernel": minor
---

Raise the default serving extension HTTP connection limit per origin from 8 to 32 within each
organization partition. Configure it with `net.maxConnectionsPerOrigin` and observe queueing
with the `capybara.extension.net.pool_wait_seconds` histogram.
