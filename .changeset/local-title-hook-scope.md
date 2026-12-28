---
"@capybara-hq/plugin-sdk": patch
"@capybara-hq/kernel": patch
---

Distinguish local title calls in model hooks and usage reports by `conversationKind: "local"`.
These calls identify the owner and conversation without assigning a native agent or run.
