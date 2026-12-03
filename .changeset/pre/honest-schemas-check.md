---
"@capybara-hq/plugin-tools": patch
---

Report foreign-schema references in plugin migration SQL as errors in `capybara-plugin check`. Allow unqualified objects, the plugin's own schema and PostgreSQL catalog lookups. Keep pgvector unqualified so it resolves through the migration search path.
