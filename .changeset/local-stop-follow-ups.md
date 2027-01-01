---
"@capybara-hq/kernel": patch
"@capybara-hq/capybara": patch
---

Keep online follow-ups queued without an offline deadline while a stop is pending.
Wake them after repeated stops and restore offline waiting after a confirmed refusal.
Reject stale device enrollments and report unsent follow-ups if startup fails.
