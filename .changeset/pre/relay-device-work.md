---
"@capybara-hq/kernel": patch
---

Allow API and worker replicas to relay isolated dial-in device operations to the gateway
holding the device connection. Stream opening and socket control still require a gateway.
