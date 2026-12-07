---
"@capybara-hq/kernel": patch
---

Isolated extensions can keep `ctx.db` from setup, as in process: the handle resolves the lane's
database on each use inside a call and names the cause outside one. A lane that fails to start now
logs its mode, failure and the child's start output (bounded, before any call ran).
