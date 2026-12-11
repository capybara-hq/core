---
"@capybara-hq/kernel": patch
"@capybara-hq/testing": patch
---

An isolated extension point call's method limit (for example the 2 s of a sign-in's authorize
URL, or the 2.5 s of a usage counter read) now starts when its lane is ready. Before, the kernel's
own work ahead of the lane (the preflight slot, the grant check, the admission queue) counted
against it, so the first sign-in after a kernel start could answer `sso.unavailable` after about
2 s without the plugin running. That phase, lane start included, now has the lane start budget
(10 s, capped by the caller's deadline) and ends with a lane cold start error when it runs out;
the extension still gets only its method limit. The admin overview gives an isolated usage
counter source room for its lane start and both of its calls (`configured()` and the read)
instead of one read limit, so a slow cold start no longer leaves the source `timed_out`. Isolated
refusals of sign-in, context providers, push coverage and delivery, provider `configured()`
probes and usage counter sources are logged with their closed error code, a lane cold start
reason and the elapsed time (usage counters also with the budget and the call). The testing
package adds the `isolation-identity` fixture.
