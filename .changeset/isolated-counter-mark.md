---
"@capybara-hq/plugin-sdk": patch
"@capybara-hq/kernel": patch
"@capybara-hq/testing": patch
"@capybara-hq/capybara": patch
---

Permission catalog 11 marks `counter@1` isolatable: a usage counter runs on the isolated tier with
no full-access grant. A counter approved before keeps serving, now isolated, and its server full
access is retired once every live replica runs catalog 11. A counter that offers a custom method
fails to load on the isolated tier (`contract_refused`); it keeps loading in process only if
another forcing key still requires full access. The bootstrap review hashes are regenerated for
catalog 11. The testing package adds the `isolation-counter` fixture.
