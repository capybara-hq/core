---
"@capybara-hq/capybara": patch
---

Ship the isolation proxy configuration as a file alongside the Compose overlay so Docker Compose
can mount it into the read-only HAProxy service.
