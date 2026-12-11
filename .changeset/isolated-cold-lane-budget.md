---
"@capybara-hq/kernel": patch
---

An isolated extension call no longer spends its method limit waiting for its lane to start (after
a deploy or an idle reap): the wait has its own 10 s budget, and the limit (for example the 2 s of
`context@1` `provide`) starts once the lane is ready. Kernel callers with a short timeout (run
start's context providers, sign-in's `authorizeUrl` and `callback`, the push provider's `apps()`)
add the same budget for an isolated provider only, so an org's first run after a deploy keeps its
plugin context. A lane that did not start in time is logged as `lane_cold_start`, apart from the
provider's own timeout.
