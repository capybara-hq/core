---
"@capybara-hq/device": patch
---

Logout no longer refuses after a reboot. A command counts as stopped when the journal confirmed its
stop (while its stop control still said pending), when it was launched in an earlier boot, or when
the journal retired its tag. A logout attempt opened before a macOS reboot still matches its
credential: the pin no longer includes the volume's device number, which macOS assigns anew at
each boot.

Background command output recorded before a macOS reboot is recovered, read back and expired again
instead of blocking the command journal: an output locator records its boot, and the volume's device
number is compared only within that boot.
