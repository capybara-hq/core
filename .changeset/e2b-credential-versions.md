---
"@capybara-hq/kernel": patch
"@capybara-hq/web": patch
---

Retained cloud credential versions for the E2B transport (#2312, PR 1). Migration 0293:

- Each version carries a per-route `seq`, a keyed fingerprint, a created time and `retired_at`.
- An allocation records its `credential_origin`. A platform pin references its version
  (`ON DELETE RESTRICT`) and is checked live and unretired when reserved.
- Orphan records name either an allocation or a cleanup resource, with a reason. Abandoned
  recovery now lists its resource.

`CloudCredentials` snapshots the live key lazily with head-only dedupe and is the read-only
credential store. A retired key's fingerprint is kept as a tombstone after release, so the same key
is refused for new devices for good. Release clears retired pins before it deletes. Super admins list the versions
(`GET /api/v1/admin/devices/cloud-credentials`, Platform operation
`devices.list-cloud-credentials`, no web handoff until the page lands) and retire one (human-only). A retire only marks the version, and
is refused while anything un-retired pins it unless an E2B 401 proves the key dead. In that case
everything that names it ends retired or abandoned with an orphan record, and its devices are
marked: every later use or create of one is refused with `device.engine_unauthorized`. The production probe stays closed until the reviewed sender
is wired. The audit page's orphan list shows the resource id and the reason.
