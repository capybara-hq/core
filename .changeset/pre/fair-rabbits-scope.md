---
"@capybara-hq/kernel": patch
"@capybara-hq/testing": patch
---

Check scope on org-owned queries in kernel integration tests. Scope session membership reads, personal tokens, org creation and selection, invitation acceptance and deployment config loading explicitly.

Limit deferred queries to their observed test files, prevent additions to the temporary baseline, and report unused entries after the full main run.

Carry the org scope through run, title, prompt suggestion and channel delivery jobs, background wake events, and catalog scope sync.
