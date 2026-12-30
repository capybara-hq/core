---
"@capybara-hq/kernel": patch
---

Bind an owner's local restart preparation to the current negotiated device connection before saving the request.

Only show the preparation candidate count for an owner with matching outstanding local work. Reading the count never contacts the device.

Check an owner's saved preparation against the original system boot, current connection and remaining recovery window before recommending a restart.
