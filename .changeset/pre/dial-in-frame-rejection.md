---
"@capybara-hq/kernel": patch
---

A dial-in frame whose handling fails now closes its socket (1011) instead of escaping as an
unhandled rejection that could end the kernel process.
