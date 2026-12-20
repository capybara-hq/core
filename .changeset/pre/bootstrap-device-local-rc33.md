---
"@capybara-hq/capybara": patch
---

Pin device-local 0.1.0-rc.33 in the bootstrap manifest so isolated setup registers
the provider without reading `ctx.dialIn` or `ctx.devices` (capybara-hq/plugins#589).
Update device-docker to 0.1.0-rc.45 from the same marketplace revision. Deployments
that approved the previous bootstrap batch must approve the new review hashes.
