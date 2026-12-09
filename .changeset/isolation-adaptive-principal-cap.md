---
"@capybara-hq/kernel": patch
---

Isolated extensions: while a replica's event loop is saturated, the principal holding most of an extension's in-flight calls gets a lower in-flight cap, so other principals' calls are not slowed by its call-level kernel work.
