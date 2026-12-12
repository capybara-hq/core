---
"@capybara-hq/plugin-sdk": minor
"@capybara-hq/kernel": patch
"@capybara-hq/device": patch
"@capybara-hq/capybara": patch
---

Truthful device write results and clearer consent text (device model acceptance #1556).

- Kernel: a `Bash` result on a device that merges a command's writes from an overlay ends with notes for the paths the computer did not keep (protected paths such as a new `.git`), the ones it did not merge because they changed there meanwhile, and a merge that failed closed; long lists are clipped with "… and N more" and keep their counts. The notes are part of the logged tool result (no `DriftReason`).
- SDK: `outsideSandboxConsentMessage` and `outsideSandboxConsentOf` give a device's outside-sandbox consent refusal a machine-readable head (`consent_needed[timeout prompt=0a1b2c3d]: …`) on an ordinary scope denial; `OutsideSandboxConsentReason` and `OutsideSandboxConsentRefusal` name its parts.
- Device: an outside-sandbox consent refusal now crosses the wire as a scope denial (`denied`) with that head, instead of a generic error. Kernel: the model gets a text per reason (never, not now, no answer with or without a queued prompt id, dialog budget spent, consent file unreadable, allowed after the deadline) saying what happened, what the owner can do on the computer and not to retry in a loop; host service consent refusals say the same per reason.
- Device: the `outside-sandbox on` text reads in plain English (and its Chinese text matches).
- `capybara-device logout` gives its credential up at the deployment (`POST /api/v1/device/logout`): the machine is revoked and the device is shown as logged out (已登出), not offline, until a machine signed in to the same device connects; its owner can delete it. An unreachable deployment is said, with how to remove the device there. Migration 0262 adds `devices.logged_out_at`.
- Kernel: a machine whose hello names another program run than its last one (the program ended, and stopped its host services) has the device's host service placements no stop is owed for forgotten, so the kernel no longer takes a service of the old run for running; the next ensure starts it again. Migration 0263 adds `device_machines.program_run_id`. Device: while the start-up sweep of a previous run's host services cannot read the process table, host services stay off (each launch tries the sweep again first).
