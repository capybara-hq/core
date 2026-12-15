---
"@capybara-hq/kernel": patch
---

Refuse admission for an extension and organization with a malformed stored capacity override. Log and count invalid reads and allow a super admin to repair the row with a complete dedicated override.

Isolated calls now receive a retryable overload if the organization capacity lookup fails or takes 200 ms. The read failure counter uses only plugin and reason labels.
