---
"@capybara-hq/kernel": patch
---

An isolated extension's `ctx.queue.add` on its own queue needs only `permissions.queue`, as in
process: the broker owes it through the outbox without requiring `permissions.outbox`. A staged
effect on the isolated tier (`ctx.outbox.add`, `ctx.triggers.emit` or `ctx.inbox.post` with `tx`)
now passes the checks of its direct form, declaration and grant, so a revoked trigger type or inbox
refuses it at once.
