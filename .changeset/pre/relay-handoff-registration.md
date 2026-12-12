---
"@capybara-hq/kernel": patch
---

Avoid reporting a missing extension handoff table and scheduling a redundant login repair when another worker finishes registering the table during a relay scan.
