---
"@capybara-hq/device": minor
---

Upgrade the device program to protocol 9. Deploy the matching kernel and device-local provider
before upgrading this program. Owners can approve work in the web app within two local limits.
Host services and commands outside the sandbox both default to off.

The program never replays old commands during an upgrade. If it cannot verify that old work
stopped, restart the computer or review the option to retire old work on the device page.
Review the updated local-agents service and grant fresh consent before using it.
