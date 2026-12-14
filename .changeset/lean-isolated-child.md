---
"@capybara-hq/kernel": patch
---

Reduce isolated extension startup work by keeping database services and host identity verification out of the worker's static imports.
