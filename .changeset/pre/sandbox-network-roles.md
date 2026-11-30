---
"@capybara-hq/capybara": patch
---

`docker/compose.yaml`: api and gateway join the internal `sandbox` network with worker. Every kernel
role calls the sandbox provider, and without it the browser live view (`/device/stream`) never
opened. `sandbox-proxy` stays unpublished and allowlisted, and web still cannot reach it.
