---
"@capybara-hq/kernel": patch
---

Isolated channel gateways: a `connect` term fenced because its grant could not be confirmed (a
failed recheck query, a recheck still pending at the settle deadline, an expired or unreadable
grant epoch) stops serving and reopens after a jittered 0.5–8 s backoff once a fresh admission
checks PostgreSQL again; a revocation or denial still ends it for good, and five consecutive
inconclusive fences hand it to the channel supervisor's backoff. Such fences of in-flight calls
are logged (`isolated extension grant fenced without a revocation`) and counted in
`capybara.isolation.rejections` (`grant_recheck_failed`, `grant_recheck_deadline`, `grant_epoch_expired`,
`grant_epoch_unconfirmed`, `grant_gateway_closed`), alerted by `IsolationGrantFences`. An isolated
model call whose grant could not be confirmed fails as `agent.model_unavailable`, not `model.auth` (#2195).
