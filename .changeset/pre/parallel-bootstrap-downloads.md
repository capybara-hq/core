---
"@capybara-hq/kernel": patch
"@capybara-hq/capybara": patch
---

A first start downloads the bootstrap plugins' npm packages four at a time instead of one by one. Each package is still checked against its pinned sha512 before anything is installed.
