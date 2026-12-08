---
"@capybara-hq/kernel": patch
---

Move isolated extension RPC to an authenticated Unix socket for each lane and reuse the same
connection for concurrent calls. Upgrade the kernel, Engine guard and isolation runtime together.
