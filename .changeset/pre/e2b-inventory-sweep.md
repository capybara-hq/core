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
allocation's own key version, or, when that version was released or retired (or recovery ended
with the sandbox still listed), sends one `DELETE` with the route's newest key after recording
the attempt. An unclear outcome is never replayed blindly: a later listing settles it, with
retries backing off and taking at most 5 of the 20. Markers match across the deployment's E2B
routes; only an allocation's own route acts on it, and unknown markers are only counted. New
metrics: `capybara.device.e2b_orphans{reason}`, `capybara.device.e2b_orphans_outcome_unknown`,
`capybara.device.e2b_inventory_truncated` and
`capybara.device.e2b_inventory_unavailable{reason,placement}` (`markers`, `closed`, `no_head`).
The E2B transport resolves its markers for every request. The production E2B listing stays
closed until the brokered host route ships.

The super admin's orphan candidate list shows the marker to search the provider console for (the
keyed E2B marker, or none without a verified secret) instead of asking to correlate UUIDs.
