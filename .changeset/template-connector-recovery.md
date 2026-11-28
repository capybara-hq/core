---
"@capybara-hq/kernel": patch
---

Refresh a template connector's stale tools when it is re-enabled. Keep a template switch
on while its connector provider is unavailable and let reconciliation create the connector.
