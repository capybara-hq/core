---
"@capybara-hq/plugin-sdk": minor
"@capybara-hq/kernel": minor
---

Add extension outbox effects and require idempotency keys when posting inbox items or emitting triggers. Extensions can stage effects in their own database transaction for durable delivery by the kernel.
