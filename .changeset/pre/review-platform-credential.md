---
"@capybara-hq/plugin-sdk": patch
"@capybara-hq/kernel": patch
---

Share deployment field ownership checks between manifest readers, config validation and the kernel.
Existing unmarked placements remain readable. Isolated organization calls using platform-only
credentials require an explicit platformCredential declaration with a fixed method and exact path.
