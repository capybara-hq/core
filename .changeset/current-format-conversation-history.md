---
"@capybara-hq/kernel": patch
---

Normalize retained conversation history before replay uses only current permission and device-path schemas. Migration 0209 removes incompatible histories and their descendants after the operator exports them. Follow the 0209 maintenance instructions in the upgrade guide before applying the migration.
