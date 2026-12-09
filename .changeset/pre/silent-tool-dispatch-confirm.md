---
"@capybara-hq/kernel": patch
"@capybara-hq/capybara": patch
---

A plugin tool allowed without asking no longer fails as "no longer available" when an unrelated
grant change lands during the call: the lease confirms again before dispatch, and a refusal says
whether the permission was revoked, could not be confirmed, or the tool was updated.
