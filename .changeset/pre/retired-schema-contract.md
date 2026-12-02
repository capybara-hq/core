---
"@capybara-hq/kernel": patch
---

Contract the retired pre-release schema with migration 0211. Existing deployments must complete the pre-release cleanup cutover, including the verified 0210 export and a full PostgreSQL backup, before upgrading. See the pre-release cleanup release notes for the in-place upgrade and rollback sequence.
