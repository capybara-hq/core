---
"@capybara-hq/plugin-model-fake": patch
---

Use `noCache: true` instead of `cache: "none"` to omit a model's prompt cache declaration.
The stock deployment schema now supports isolated execution. Omit both fields for the default
cache or set `cache` to a full cache declaration.
