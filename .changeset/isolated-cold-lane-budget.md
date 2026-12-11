---
"@capybara-hq/kernel": patch
---

An isolated extension call no longer spends its method limit waiting for its lane to start (after
a deploy or an idle reap): the wait has its own 10 s budget, and the limit (for example the 2 s of
`context@1` `provide`) starts once the lane is ready. Kernel callers with a short timeout add the
same budget for an isolated provider only: run start's context providers, sign-in's `authorizeUrl`
and `callback`, a device registration's push coverage check, push delivery, the overview's usage
counter sources (`configured` and `readUsageCounters`), directory sync's member pages and file
previews. The public `GET /api/v1/meta`
keeps its 2 s per push provider: on a cold lane it lists no coverage for that provider this time,
and the lane start it triggered continues, so the next request lists it. A lane that did not start
in time is logged as `lane_cold_start`, apart from the provider's own timeout.

The cost of not losing plugin context: on a cold lane, an org's run start may wait up to about
12 s (the 2 s limit plus the 10 s lane start budget) for an isolated context provider, typically
the first run of each org after a deploy or an idle reap. Prewarming those lanes is noted in plan
row 2.2f.
