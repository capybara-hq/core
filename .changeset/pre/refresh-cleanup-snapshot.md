---
"@capybara-hq/kernel": patch
---

Refresh multipart cleanup evidence from a new primary snapshot so a DELETE credential check cannot block its own refresh on grant or policy rows. Keep the locked checks before sending.
