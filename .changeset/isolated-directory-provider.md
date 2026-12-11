---
"@capybara-hq/plugin-sdk": patch
"@capybara-hq/kernel": patch
"@capybara-hq/testing": patch
"@capybara-hq/capybara": patch
---

The permission catalog marks `directory@1` isolatable (catalog 10): a directory provider runs on
the isolated tier with no full-access grant, its vendor credentials placed by the kernel's
credential broker. A directory provider approved before keeps serving, now isolated, and the forcing
key it alone carried is retired once every live replica runs catalog 10. The testing package adds the
`isolation-directory` fixture.
