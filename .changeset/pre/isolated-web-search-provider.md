---
"@capybara-hq/plugin-sdk": patch
"@capybara-hq/kernel": patch
"@capybara-hq/testing": patch
"@capybara-hq/capybara": patch
---

The permission catalog marks `web-search@1` isolatable (catalog 10): a web search provider runs on
the isolated tier with no full-access grant, its credentials placed by the kernel's credential
broker. A search provider approved before keeps serving, now isolated, and the forcing key it alone
carried is retired once every live replica runs catalog 10. A provider that also offers
`web-fetch@1` keeps that point's full access. The testing package adds the `isolation-web-search`
fixture.
