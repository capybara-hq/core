---
"@capybara-hq/kernel": patch
"@capybara-hq/testing": patch
---

Pin the E2B supervisor to the shared v2 agent in sandbox image 0.1.0-rc.45.
Use a private template built from that image. Network updates that return 404 or 409
now refuse work while keeping the sandbox allocation. The fake returns 404 for a paused update.
