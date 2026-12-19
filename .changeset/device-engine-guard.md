---
"@capybara-hq/kernel": patch
---

Adds the device-engine guard (`dist/sandbox/device-engine-guard/main.js`), the planned sole holder of
the device Engine socket. Each connection holds one Engine connection and forwards business
requests only after a fresh measured attest on it, refuses container creates on networks the kernel
did not label or Compose made, and caps connections. The isolation guard can serve the matching
peer probe (`EXTENSION_ENGINE_PROBE_SOCKET`, `EXTENSION_ENGINE_PROBE_KEY`). Neither is wired into
Compose yet.
