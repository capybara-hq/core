---
"@capybara-hq/kernel": patch
"@capybara-hq/capybara": patch
---

An unattended run whose command review asks now records the held class on its task run
(`review:command`, `review:write`, `review:read` in `missing_grants`). The automation page's run
history shows it; it is never a grant: `addGrants` refuses it, and it raises no inbox attention.
