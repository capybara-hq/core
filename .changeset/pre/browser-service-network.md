---
"@capybara-hq/plugin-sdk": minor
---

Add optional `DeviceProvider.syncServiceNetwork` for owner devices and a kernel-issued
sandbox service request route. Relay the full replacement with `service.network`.
Keep per-conversation proxy credentials on the supervisor socket and acknowledge only
after enforcing the replacement and closing retired contexts and tunnels.
