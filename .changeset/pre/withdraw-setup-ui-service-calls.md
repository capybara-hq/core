---
"@capybara-hq/kernel": patch
---

Abort in-flight setup checks, UI callbacks, and device service event deliveries when their
registration is withdrawn. Other registrations on the same extension can continue serving.
