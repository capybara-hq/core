---
"@capybara-hq/capybara": patch
---

Update the official marketplace and bootstrap pins to plugins commit 93610de1c (plugins#515): jina
0.1.0-rc.17 (the reader keeps the API key in the kernel when isolated, through a `web-fetch.fetch`
credential placement; `readerUrl` is platform-only), and connector-mcp 0.1.0-rc.19,
connector-openapi 0.1.0-rc.19 and device-local 0.1.0-rc.29, which the marketplace commit carries.
Regenerate the Compose bootstrap review preseeds: a deployment approved at the earlier pins approves
the new batch once.
