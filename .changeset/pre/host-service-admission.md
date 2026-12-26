---
"@capybara-hq/kernel": patch
---

Reserve time for scheduling an approved local host service start so its readiness and reply
windows still fit after dispatch. Keep probes and file transfers on their existing deadlines.
