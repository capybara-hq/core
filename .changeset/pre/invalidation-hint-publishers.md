---
"@capybara-hq/capybara": patch
"@capybara-hq/kernel": patch
---

The kernel's writers now publish account invalidation hints after their commit (a rollback
publishes nothing): catalog requests (`requests` to the requester, the followers and the org's
admins; a request the super admin decides also `platform-inbox`), tool approvals, personal inbox
items, automation offers, org notices and their dismissal, and skill change requests (`inbox`),
the org's extension, model and connector switches, catalog intent changes and settled plugin
effects (`capabilities` to the org's members), and platform notices and their dismissal
(`platform-inbox` to the super admins). Open `me/stream` connections refetch on them. The
Redis-free CLI contexts publish nothing (no bus).
