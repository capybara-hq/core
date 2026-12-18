---
"@capybara-hq/kernel": patch
---

Isolated extensions: the child now sends an invocation's `ctx.db` connection checkout waits (the
`capybara.isolation.pg_acquire_seconds` histogram and the `capybara.isolation.pgAcquire`
diagnostics channel) on the call's terminal RPC frame instead of in a separate
`broker.metrics.pgAcquire` callback, so a call costs no extra frame, hop or serving callback
permit for its metric, traced or not (#1519). The terminal frame is the answer or the error
alike: a call that fails (a refused lease at the lane's limit, an exhausted backend pool) or is
cancelled or runs out of time still reports its waits, and failed checkouts now count with how
long they waited. The kernel asks for them only on an org lane of a revision that declares
tables. Only a lane that closes before the child answers, or an answer at the frame budget's
edge, sends none. At most 64 samples per frame, rounded to the microsecond.
