---
"@capybara-hq/testing": patch
---

isolation-load: add the `smoke` profile, the `ci` topology and load for one minute per arm judged
for correctness only (any failed call or a sibling replica that never refused the revoked grant
fails the run; budgets are recorded, not judged). Pull requests run it unless they touch a
performance path or carry the `full-load` label.
