---
"@capybara-hq/capybara": patch
"@capybara-hq/kernel": minor
---

Add the revision grant store: migration 0235 creates `extension_revision_grants` (one admin
approval per exact package revision, keyed by plugin, version and sha512) with its named org
scope, and adds the approved and candidate revision to `extension_installs`. Shadow mode: the
legacy permission snapshots still govern admission, and grant writes advance the grant epoch.
