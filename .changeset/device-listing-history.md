---
"@capybara-hq/kernel": patch
---

The kernel records a change history for device access listings: triggers advance a per-org counter when a conversation's device, owner, parent or deletion changes, when a device or its instance changes owner, provider or deletion, when the org's provider switch or config copy changes, and on every loopback grant write. A reader returns the binding, grant-row and permission counters from one snapshot, and an hourly sweep removes the counters of deleted entities after an hour.
