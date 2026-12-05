---
"@capybara-hq/plugin-sdk": minor
"@capybara-hq/kernel": patch
"@capybara-hq/capybara": patch
---

Device permission support may carry the current connection's project reach facts
(`projectReach: { owner, enforces }`), and `projectReachNeedsUpdate` decides whether a device
program must be updated for a platform or org project reach ceiling. The member permission
preview reports such a device as unavailable with the `device-update` cause, and the web shows an
upgrade notice.
