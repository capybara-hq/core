---
"@capybara-hq/kernel": patch
---

Third-party sign-in starts are rate limited per client address: `GET` and `POST
/api/v1/auth/sso/:plugin/start` share the named throttler `sso-start-ip` (120 a minute, 429
`auth.rate_limited` with `retry-after`). An isolated identity source's sign-in calls (start and
callback) queue under a principal of their own, `anonymous-identity`, so a flood of anonymous
starts reaches `queue_full` there and no longer crowds out the deployment's other isolated calls
(a push provider's). A context provider or sign-in call that the kernel's own time limit ended is
logged as `caller_timeout`.
