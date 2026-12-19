---
"@capybara-hq/plugin-sdk": patch
"@capybara-hq/kernel": patch
"@capybara-hq/testing": patch
"@capybara-hq/capybara": patch
---

The dial-in `settled` receipt no longer has a `sameBoot` proof: protocol 8 work recorded no process containment, so only a reboot of the original machine settles it. The kernel now challenges a machine that owes legacy work on its original boot even when only host debt is owed, so the device can stop what it can and ask its user to restart, and it accepts only a reboot receipt. The fake dial-in machine's `settle` option returns `false` or a reboot proof.
