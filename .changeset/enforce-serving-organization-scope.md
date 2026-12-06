---
"@capybara-hq/kernel": patch
---

Serve an installed extension only in organizations covered by every active revision grant.
The startup gate refuses to start while a required plugin lacks an all-organization grant.
Check organization access again before running a plugin tool.
