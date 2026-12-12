---
"@capybara-hq/kernel": patch
---

An isolated extension's `ctx.queue.add` on its own queue needs only `permissions.queue`, as in
process: the broker owes it through the outbox without requiring `permissions.outbox`. A staged
`ctx.outbox.add` on the isolated tier now requires `permissions.outbox`, as the in-process add does.
