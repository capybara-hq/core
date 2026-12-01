---
"@capybara-hq/kernel": patch
"@capybara-hq/testing": patch
---

Scope identity and catalog queries at verified tenant boundaries and explicitly mark
deployment-wide operations. Remove the integration scope exceptions covered by the fixes and
make direct configuration test calls use their expected tenant or platform scope.
