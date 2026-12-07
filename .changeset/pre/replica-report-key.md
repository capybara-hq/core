---
"@capybara-hq/kernel": patch
---

Derive a dedicated key for replica report IDs. Rotating the deployment's active
master key changes the replica IDs shown in status reports and isolation logs.
