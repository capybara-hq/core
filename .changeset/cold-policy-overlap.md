---
"@capybara-hq/kernel": patch
"@capybara-hq/testing": patch
---

A cold isolated admission starts its org capacity policy read when its grant check goes to the
database, so the two overlap instead of running one after the other. Only the kernel's read runs
early. Its outcome, errors, logs and metrics are consumed only after the grant passes, and a refused
call keeps its preflight slot until its read settles. A warm admission reads after its cached grant,
as before. The preflight's kernel query trace now records when a scoped standalone read ends and
whether it succeeded. The isolation load harness counts overlapping nested stages and round trips
once when it derives a stage's own time.
