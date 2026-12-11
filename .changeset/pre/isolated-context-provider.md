---
"@capybara-hq/plugin-sdk": patch
"@capybara-hq/kernel": patch
"@capybara-hq/testing": patch
"@capybara-hq/capybara": patch
---

The permission catalog marks `context@1` isolatable (catalog 10): a context provider runs on the
isolated tier with no full-access grant. A context provider approved before keeps serving, now
isolated, and its server full access is retired once every live replica runs catalog 10. The
testing package adds the `isolation-context` fixture for the isolated plugin harness.
