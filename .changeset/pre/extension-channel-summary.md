---
"@capybara-hq/kernel": patch
"@capybara-hq/capybara": patch
---

The admin extension view lists `provides`, the manifest's extension points in declared order.
`GET /api/v1/admin/extensions/:name/channel-connections/summary` counts an extension's channel
connections across orgs and lists the failing ones, those not switched off whose last error is set
(Platform operation `extensions.platform-channel-summary`).
