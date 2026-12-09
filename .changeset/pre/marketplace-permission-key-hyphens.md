---
"@capybara-hq/plugin-sdk": patch
"@capybara-hq/plugin-tools": patch
---

Marketplace manifests accept permission keys whose category has hyphenated segments, such as the
push delivery keys `permissions.net.apns-provider-token:…` and
`permissions.net.google-service-account:…`. `capybara-plugin marketplace --write` refused them. A
category is now dot-separated segments of lowercase letters and hyphens, each starting and ending
with a letter, at most 63 characters; empty and hyphen-edged segments are refused.
