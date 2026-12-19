---
"@capybara-hq/kernel": patch
"@capybara-hq/testing": minor
---

`@capybara-hq/testing` gains `startDeviceEngineGuardHarness`: the real device-engine guard started
in-process with a fresh test caller secret, deployment ID, K and pinned images in temp
directories, and a one-connection client that drives the challenge, the attest (its proof computed
independently), business requests and the exec upgrade, directly or through sandbox-proxy. The
kernel exports `startDeviceEngineGuard`, `DeviceEngineGuardOptions` and `GuardReason` for it.
