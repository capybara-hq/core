---
"@capybara-hq/testing": patch
---

Allow isolated dual-replica tests to supply a pinned offline required object store through
`requiredStoreArchive`. Each replica checks the elected isolated install before IPC readiness
and around the fixed storage operations.
