---
"@capybara-hq/capybara": patch
"@capybara-hq/kernel": patch
"@capybara-hq/web": patch
---

Use current device sandbox settings in configuration, stored policy, and the org settings API.
Reject unknown startup keys through ordinary config validation and retain the validated permission
publication barrier and transactional revocation.

The database migration preserves restrictions from stored permission settings and inherited
device allowlists before the current readers start.
