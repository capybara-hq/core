---
"@capybara-hq/kernel": patch
"@capybara-hq/capybara": patch
---

Refuse direct npm/file/git and cross-marketplace imports onto marketplace-owned catalog items (`409 catalog.marketplace_item`), and enforce `installedExtensionTier` trust admission in `ExtensionAdminOps.install` (`409 extension.admission_refused`) before advancing `extension_installs`.
