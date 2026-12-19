---
"@capybara-hq/kernel": patch
"@capybara-hq/testing": patch
---

Traced isolated calls report more of a cold burst's time (diagnostics only, nothing without a
subscriber): a pool checkout (and whether it opened a PostgreSQL session) and an awaited grant
epoch read are published as wait records of the kernel query trace, and three cheap stages cover
the kernel's own work from the preflight's end to the request's send (`invoke-scope`,
`invoke-entry`, `lane-bind`). The isolation load harness neither counts nor subtracts the waits,
so no verdict input changes.
