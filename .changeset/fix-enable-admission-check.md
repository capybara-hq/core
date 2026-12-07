---
"@capybara-hq/kernel": patch
---

Enforce trust admission (`installedExtensionTier` + `assertIsolatedSection` using the revision's live grant) in `ExtensionAdminOps.enable` and `enableUnlessOccupied`, returning `409 extension.admission_refused` without mutating state when the revision would be rejected by the host.
