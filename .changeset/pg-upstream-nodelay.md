---
"@capybara-hq/kernel": patch
---

The isolated extensions' PostgreSQL multiplexer turns Nagle off on its TCP upstream socket. With
Nagle on, every statement from an isolated extension to a remote PostgreSQL waited for a delayed
ACK, about 40 ms each.
