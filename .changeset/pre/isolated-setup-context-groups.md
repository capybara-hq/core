---
"@capybara-hq/kernel": patch
---

Identify unavailable `ctx.dialIn` and `ctx.devices` reads during isolated extension setup in
lane startup warnings. The kernel supplies the diagnostic without exposing extension error text.
