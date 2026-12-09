---
"@capybara-hq/kernel": patch
"@capybara-hq/capybara": patch
---

A connector disabled during a tool call is a tool error even when the connector wraps the
refresh failure or an isolated connector's RPC drops the error's class.
