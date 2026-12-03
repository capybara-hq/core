---
"@capybara-hq/kernel": patch
---

Lock `devices` (`FOR KEY SHARE`), `device_service_events`, and `device_service_event_cursors` in parent-to-child order inside `ServiceEvents.markDelivered` to prevent PostgreSQL deadlocks (`40P01`) against concurrent device deletion.
