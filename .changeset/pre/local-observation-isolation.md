---
"@capybara-hq/kernel": patch
---

Prepare separate, owner-bound reads for local command suggestions and goal status.
The read callbacks cannot use their person handle to start services or write conversation events.
This change adds no user-facing operations.
