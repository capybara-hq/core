---
"@capybara-hq/kernel": patch
"@capybara-hq/testing": patch
---

An isolated lane start checks the package tree it stages for the child against the file digests
of the reviewed archive (a configured archive's snapshot, an install's verified package bytes),
held outside the cache, and refuses a tampered, planted or missing file before the guard sees it.
