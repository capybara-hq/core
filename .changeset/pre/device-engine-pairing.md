---
"@capybara-hq/kernel": patch
"@capybara-hq/capybara": patch
---

Adds the device Engine pairing record (`device_engine_pairings`, migration 0292) and the production
Docker route on it, not yet wired into device dispatch. New platform-only config:
`deployment.id` (`CAPYBARA_DEPLOYMENT_ID`) and `sandbox.dockerEngine.url`. The route attests
through sandbox-proxy and the device-engine guard on one connection that it never redials. Every
attest checks the guard's answer against `deployment.id` and the pairing record, and refuses a
missing required fact. The first attest enrolls the Engine automatically when no Docker device
exists. New CLI command `capybara device-engine enroll` for human re-enrollment.
`capybara doctor isolation` now prints the pairing state and the AppArmor (SELinux) note, and flags
the guard's missing-source test switch.
