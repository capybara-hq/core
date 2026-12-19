---
"@capybara-hq/kernel": patch
---

Isolated dial-in requests carry an admission MAC keyed from the kernel keyring, bound to the org,
device, request, connection, generation and expiry, and the gateway verifies it before writing a
frame or correlating an answer: write access to Redis alone can no longer forge or redirect work.
