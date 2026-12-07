---
"@capybara-hq/kernel": patch
"@capybara-hq/capybara": patch
---

Remove the legacy extension permission snapshots. Catalog and extension administration read
revision grants, and the admin extension view batches its grant and scope reads. The inventory
reports actual replica placements under `placements`, with the `placement` of each revision. Stop
all serving replicas before running the migrations for this release.
