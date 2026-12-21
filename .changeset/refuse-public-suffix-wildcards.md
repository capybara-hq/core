---
"@capybara-hq/plugin-sdk": patch
"@capybara-hq/kernel": patch
"@capybara-hq/capybara": patch
---

Reject public suffix wildcards such as `*.github.io` in new public host allowlists and operation rules. Existing platform and organization settings remain readable. Replace these entries with narrower domains before saving the list again.
