---
"@capybara-hq/kernel": minor
"@capybara-hq/web": patch
---

E2B sandboxes get keyed markers and an inventory sweep (#2312). The new kernel config
`devices.e2b.markerSecret` (secret, platform-only, 32 bytes in base64) keys each sandbox's
`capybara-sandbox-name` and the deployment's `capybara-deployment` metadata as HMACs. PostgreSQL
keeps only its check value, written once by the first E2B create; a missing secret or a check
mismatch refuses every E2B transport call, so a database clone with another secret can adopt,
match or delete none of the deployment's sandboxes. Never rotate the secret, and run one live
database per E2B team.

Every 10 minutes the worker lists each E2B route's sandboxes by the deployment marker and deletes
only late-create orphans: a sandbox whose marker maps to a dead allocation, seen twice at least
10 minutes apart in database time, at most 20 per org per run. It stages the deletion on the
allocation's own key version, or, when that version was released or retired, sends one `DELETE`
with the route's newest key after recording the attempt (an unclear outcome is never replayed:
the next listing settles it). Unknown markers are only counted. New metrics:
`capybara.device.e2b_orphans{reason}`, `capybara.device.e2b_inventory_truncated` and
`capybara.device.e2b_inventory_unavailable{reason,placement}`. The production E2B listing stays
closed until the brokered host route ships.

The super admin's orphan candidate list shows the marker to search the provider console for (the
keyed E2B marker, or none without a verified secret) instead of asking to correlate UUIDs.
