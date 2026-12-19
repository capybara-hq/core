---
"@capybara-hq/kernel": patch
---

Isolated device providers (test seam only): lifecycle, file and command calls run through the
broker step on a host-built request, and the dial-in relay carries these ordinary requests to the
authenticated socket with the body bound into the pin. The child relays a one-use receipt and
never sees file bytes, command input or output.
