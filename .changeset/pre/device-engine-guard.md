---
"@capybara-hq/kernel": patch
---

Adds the device-engine guard (`dist/sandbox/device-engine-guard/main.js`), the planned sole holder of
the device Engine socket. Callers prove the new `sandbox.engineGuard.callerSecret` (secret,
platform-only) on a per-connection challenge before they can attest. Each connection then holds
one Engine connection and forwards only allowlisted requests after a fresh measured attest on it.
Container and network creates must use networks with the kernel's profile, never one Compose made.
Connections, attests and tunnels are bounded. The isolation guard can serve the matching peer probe
(`EXTENSION_ENGINE_PROBE_SOCKET`, `EXTENSION_ENGINE_PROBE_KEY`). Neither is wired into Compose yet.
