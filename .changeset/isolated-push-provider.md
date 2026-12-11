---
"@capybara-hq/plugin-sdk": patch
"@capybara-hq/kernel": patch
"@capybara-hq/testing": patch
"@capybara-hq/capybara": patch
---

Permission catalog 10 marks `push-provider@1` isolatable: a push provider runs on the isolated tier
with no full-access grant, its sends going through the kernel's push broker. A push provider
approved before keeps serving, now isolated, and its server full access is retired once every live
replica runs catalog 10. The bootstrap review hashes are regenerated for catalog 10. The isolated
test harness no longer needs `pushProviderFixture` (still accepted, it changes nothing).
