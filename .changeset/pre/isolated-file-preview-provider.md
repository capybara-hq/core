---
"@capybara-hq/plugin-sdk": patch
"@capybara-hq/kernel": patch
"@capybara-hq/testing": patch
"@capybara-hq/capybara": patch
---

The permission catalog marks `file-preview@1` isolatable (catalog 10): a file previewer runs on the
isolated tier with no full-access grant, reading the file only through the kernel's read grant. A
previewer approved before keeps serving, now isolated, and the forcing key it alone carried is
retired once every live replica runs catalog 10. The testing package adds the
`isolation-file-preview` fixture.
