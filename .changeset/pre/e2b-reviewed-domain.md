---
"@capybara-hq/kernel": patch
"@capybara-hq/testing": patch
---

Use the reviewed E2B domain when sandbox responses omit it. Reject conflicting domains.
The fake E2B server now omits the field by default, matching the hosted API.
