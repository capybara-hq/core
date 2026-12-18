---
"@capybara-hq/device": patch
---

Commands the earlier device program (protocol 8) started are no longer reported as stopped on the same boot, on Linux and macOS: they ran without process containment, so a process that left their session could still run unseen. The device still stops what it can prove is theirs, says once (and in `capybara-device status`) that the computer needs a restart, and settles them with the deployment after the restart.
