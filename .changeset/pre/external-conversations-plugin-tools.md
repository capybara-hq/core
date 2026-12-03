---
"@capybara-hq/plugin-tools": patch
---

`capybara-plugin check` lets a `conversation-target@1` provider use `ctx.conversations` (its
external-conversation methods) without declaring `permissions.conversations`.
