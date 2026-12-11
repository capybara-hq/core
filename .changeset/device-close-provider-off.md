---
"@capybara-hq/plugin-sdk": minor
---

`DEVICE_CLOSE_PROVIDER_OFF` (4004): the WebSocket close code the kernel sends a connected machine
when its device's provider is switched off for the device's organization or the deployment. Not a
network drop: the program must stop every host service it runs and keep reconnecting with backoff
(not exit), so it can confirm the owed stops once the provider is on again.
