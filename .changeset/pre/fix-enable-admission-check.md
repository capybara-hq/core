---
"@capybara-hq/kernel": patch
---

Enforce trust-tier admission (`installedExtensionTier`) in `ExtensionAdminOps.enable` and `enableUnlessOccupied`, returning `409 extension.admission_refused` without mutating state when `installedExtensionTier` returns `"refused"`, while letting revisions awaiting approval enable as pending until approved.
