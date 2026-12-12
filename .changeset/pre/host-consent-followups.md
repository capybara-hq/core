---
"@capybara-hq/device": patch
"@capybara-hq/kernel": patch
"@capybara-hq/capybara": patch
"@capybara-hq/plugin-sdk": patch
---

Concurrent host-service starts for the same files and entry share the on-machine consent
question. A request whose deadline elapses while the question is open reports `pending`.
The kernel explains the Not now cooldown and logs start refusals with the service key, reason,
and any queued prompt ID.
