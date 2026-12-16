---
"@capybara-hq/kernel": patch
"@capybara-hq/web": patch
---

Set public access for devices without an owner at the platform level and let
organizations restrict it. Show the configured and confirmed networks separately.
Remove per-device public network editing and administrative project reach and
outside-sandbox settings. Keep owner consent and Browser port approvals separate.

Use the offline cutover in docs/development.md for migration 0286. The database
baseline denies public access by default. Verify the new publication and worker
convergence before reopening traffic. After migration, use only the new code.
