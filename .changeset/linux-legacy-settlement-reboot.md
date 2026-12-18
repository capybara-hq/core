---
"@capybara-hq/device": patch
---

On Linux, commands the earlier device program (protocol 8) started are no longer reported as stopped on the same boot: they ran without process containment, so a process that left their session could still run unseen. The device still stops what it can prove is theirs, tells you to restart the computer, and settles them with the deployment after the restart.
