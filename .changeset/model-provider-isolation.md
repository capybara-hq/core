---
"@capybara-hq/plugin-sdk": patch
"@capybara-hq/kernel": patch
"@capybara-hq/testing": patch
---

Catalog 18 admits isolated model-provider@2 revisions. The kernel retires the provider forcing key once every live replica reaches catalog 18. Other full-access requirements still apply. Remove modelProviderFixture from test admissions before upgrading.

Both tiers now reject embedding inputs over the listing's maxInputTokens or missing a valid limit with invalid_request before dispatch. Expected cancellations no longer emit isolated model failure warnings.
