---
"@capybara-hq/kernel": patch
---

Isolated extensions: the child now sends an invocation's `ctx.db` connection checkout waits (the
`capybara.isolation.pg_acquire_seconds` histogram and the `capybara.isolation.pgAcquire`
diagnostics channel) on the call's terminal RPC frame instead of in a separate
`broker.metrics.pgAcquire` callback, so a call costs no extra frame, hop or serving callback
permit for its metric, traced or not (#1519). The terminal frame is the answer or the error
alike: a call that fails (a refused lease at the lane's limit, an exhausted backend pool) or is
cancelled or runs out of time still reports its waits. Failed checkouts now count too, with how
long they waited: the histogram gets an `outcome` label (`ok` or `failed`), so `outcome="ok"` is
the checkout latency the histogram showed before. The kernel asks for the waits only on an org
lane of a revision that declares tables. At most 64 samples per frame, rounded to the
microsecond; only a lane that closes before the child answers sends none. The diagnostics event
carries the call id of a traced call and its failed waits apart.

New counter `capybara.isolation.pg_acquire_samples_dropped`, labelled like the histogram without
`outcome`: the samples a call could not send, those beyond its 64-sample reservoir and those left
off a terminal frame that would not fit with them, at the 256 KiB frame limit or under
write-buffer pressure (a lost metric never fails the call: the frame goes without its waits and
carries their count instead). The count is child-reported, so the kernel accepts only an integer
from 0 to 1,024 (16 reservoirs) per call and closes the lane on a fraction, a negative count,
more than that, or a count on a call that did not ask for waits.
