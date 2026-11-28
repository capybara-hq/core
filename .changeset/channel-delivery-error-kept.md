---
"@capybara-hq/kernel": patch
---

Channels: a delivery failure recorded on a connection is no longer cleared when the connection has
held for a lease period; only the connect failures it recovered from are.
