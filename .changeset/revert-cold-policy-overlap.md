---
"@capybara-hq/kernel": patch
---

A cold isolated admission reads its org capacity policy after its grant check again, as before
#2323: the overlap brought no measurable gain at 500 members, so its extra code and the preflight
slot it held for up to 200 ms after an early end are gone. The preflight query trace (the end and
outcome of scoped standalone reads, the stage tag) and the load harness's overlap-aware stage
accounting stay.
