---
"@capybara-hq/plugin-sdk": minor
"@capybara-hq/kernel": minor
---

Catalog 17 isolates supported dial-in device providers and `conversation-target@1`.
Engine and cloud providers and device access still require server full access.
Grants with the old unqualified device-provider@2 forcing key require a new review.
Bootstrap review hashes changed. Deployments that approved the previous batch must
approve the new batch as described in docs/deploy/upgrade.md.

On upgrade, revisions with that old grant enter pending review. Their running device
host services are stopped and cannot start again until the revision is reapproved.
