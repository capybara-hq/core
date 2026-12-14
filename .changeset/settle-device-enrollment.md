---
"@capybara-hq/kernel": patch
"@capybara-hq/testing": patch
---

Require protocol 9 machines to settle outstanding work before reconnecting. Fence device
requests and streams to the expected connection and bound deadline delivery with a socket ping.
