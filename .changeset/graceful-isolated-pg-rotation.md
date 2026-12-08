---
"@capybara-hq/kernel": patch
---

Let isolated extension database connections finish checked-out work before rotating them. Use a live waiting invocation to authorize replacement connections.
