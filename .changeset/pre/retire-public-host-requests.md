---
"@capybara-hq/kernel": patch
"@capybara-hq/web": patch
---

Retire public host catalog requests. Remove pending and decided requests of this kind
while retaining historical audits, approved settings and other requests. Private host
approvals and Browser port grants remain separate.

Before migration, close the old filing and org decision routes on every replica,
including direct access. Stop old writers, prevent automatic restart or rollback,
and confirm all in-flight writes have committed or rolled back. Capture request counts,
audit and settings for comparison. If the exclusive lock times out after five seconds,
keep writers stopped, clear contention, confirm the drain and rerun the migrator.

Before reopening on updated replicas only, verify zero retired rows, both validated
catalog request checks, unchanged surviving requests, audit history and settings.
Verify the removed POST and stale decisions return 404 and surviving requests still
appear in the inbox.
