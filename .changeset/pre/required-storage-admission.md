---
"@capybara-hq/kernel": patch
---

Recheck the first private storage probe's grant when another replica publishes during startup, so a valid required store can start without retrying the backend request.
