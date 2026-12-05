---
"@capybara-hq/kernel": patch
"@capybara-hq/capybara": patch
---

Wire the execution-realm decision into extension admission (plan task 1.3b, shadow mode). Isolated
admission reads the catalog's isolated points and admits a client entry beside an isolated server
under a browser full-access grant. Each replica computes and logs where every install would run,
including whether its grant covers `host.no-isolation`, without refusing anything. Once the
isolation supervisor answers a readiness probe, `host.no-isolation` is retired from live grants in
an audited, epoch-bumping write with one writer per grant generation. A proofless official revision
is admitted under pin-only through its human-reviewed grant (#1368).
