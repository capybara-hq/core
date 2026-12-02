---
"@capybara-hq/kernel": patch
---

Bind the verified org scope (`withOrgScope`) inside `ConversationStream` SSE bus and timer
callbacks (`Connection.enqueue` and `Connection.recheck`) so async stream reads and re-checks
never query org-scoped tables unscoped.
