---
"@capybara-hq/kernel": patch
---

Isolated extensions: the child now sends an invocation's `ctx.db` connection checkout waits (the
`capybara.isolation.pg_acquire_seconds` histogram and the `capybara.isolation.pgAcquire`
diagnostics channel) on the invocation's answer instead of in a separate
`broker.metrics.pgAcquire` callback, so a call costs no extra frame, hop or serving callback
permit for its metric, traced or not (#1519). The kernel asks for them only on an org lane of a
revision that declares tables; the child answers with an envelope then, and a call that took no
connection carries no samples. A failed or cancelled invocation's waits are dropped. At most 64
samples per answer, rounded to the microsecond.
