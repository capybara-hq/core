---
"@capybara-hq/kernel": patch
"@capybara-hq/capybara": patch
---

Reuse checked connections for serving Git and OAuth requests. Keep connector and credential
ownership separate, and retire the affected connections when access is withdrawn.
