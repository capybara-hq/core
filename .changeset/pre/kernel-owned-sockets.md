---
"@capybara-hq/kernel": patch
"@capybara-hq/capybara": patch
---

Reuse checked connections for the kernel's own catalog, marketplace, npm, provenance, Git
source, bootstrap and CLI requests, each owned by its service or operation and closed with it.
A connector disabled during a tool call's credential read is now a tool error, not a failed run.
