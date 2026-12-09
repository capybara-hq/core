---
"@capybara-hq/testing": patch
---

The fake channel server's `delayNext` takes `beforeRecord` to delay a request before it is
recorded (it reaches the platform late).
