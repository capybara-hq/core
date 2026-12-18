---
"@capybara-hq/device": patch
---

Logout no longer refuses after a reboot: a command whose stop the journal confirmed (while its stop
control still said pending) or that was launched in an earlier boot counts as stopped.
