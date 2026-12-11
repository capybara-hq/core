---
"@capybara-hq/device": patch
---

Sandboxed commands start much faster. On macOS the Seatbelt profile no longer repeats every
protected-name rule for each write root (a typical command has four: the project, the workspace,
the sandbox home and the temporary directory), and Seatbelt compiled that profile again for every
command: the profile is now about a fifth of its size with the same denies. Every command no
longer waits about 300 ms for its worker to end, and on macOS and Linux alike the next sandboxed
command starts on a spare worker that has already loaded the sandbox runtime (one command per
worker still; the spare holds no rules, and a command never waits more than a second for it). `commands.log` records each exec's phase timings (`timings`), and
`CAPYBARA_DEVICE_DEBUG_TIMINGS=1` prints them to stderr.
