---
"@capybara-hq/kernel": patch
"@capybara-hq/testing": patch
---

A cold isolated admission starts its org capacity policy read when its grant check goes to the
database, so the two overlap instead of running one after the other. Only the kernel's read runs
early, and its 200 ms limit counts from its start. Its outcome, errors, logs and metrics are
consumed only after the grant passes; a denied grant discards it, at the cost of a second query. A
call that ends early returns at once, but its preflight slot stays held until its read settles (up
to 200 ms), so early reads never exceed the org's preflight slots. A warm admission reads after its
cached grant, as before, and starts no read when its caller left during the grant check. The
preflight's kernel query trace now records when a scoped standalone read ends, whether it
succeeded, and the stage a round trip belongs to. The isolation load harness counts overlapping
nested stages once, and subtracts from the grant check only its own round trips.
