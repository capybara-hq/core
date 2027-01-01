---
"@capybara-hq/kernel": patch
"@capybara-hq/capybara": patch
---

Preserve reported local task status when no process observation is available. Use current turn
and connection evidence to update the display. Distinguish completed, failed and stopped tasks
from unknown status, stop stale timers, and keep history readable without device actions after
sign-out or device deletion.
