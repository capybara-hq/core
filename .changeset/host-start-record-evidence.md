---
"@capybara-hq/device": patch
"@capybara-hq/testing": patch
---

Require successful machine consent application before using it to start a host service.
Check for a live pinned key before launch and revival. Pause verification replies under
backpressure and mirror connection closure for sustained overuse in the test socket.
