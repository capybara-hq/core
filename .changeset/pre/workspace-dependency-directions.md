---
"@capybara-hq/kernel": patch
"@capybara-hq/testing": patch
---

The isolation stream comparison in the testing package imports the kernel and the SDK by package name
instead of by source paths that do not exist in an installed package. The kernel exports the isolated
stream helpers it needs.
