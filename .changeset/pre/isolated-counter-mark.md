---
"@capybara-hq/plugin-sdk": patch
"@capybara-hq/kernel": patch
"@capybara-hq/testing": patch
"@capybara-hq/capybara": patch
---

Permission catalog 11 marks `counter@1` isolatable: a usage counter runs on the isolated tier with
no full-access grant. A counter approved before keeps serving, now isolated, and its server full
access is retired once every live replica runs catalog 11. **A counter provider that offers a
custom method (any function other than `readUsageCounters`, `report` and `configured` on the
provider object, its prototype chain included) fails to load with `contract_refused` on a host with
isolation, and once catalog 11's retirement has run it cannot go back in process**: publish a
revision that offers only the SDK methods. The bootstrap review hashes are regenerated for
catalog 11. The testing package adds the `isolation-counter` fixture.
