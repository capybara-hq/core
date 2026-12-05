---
"@capybara-hq/kernel": patch
---

Kernel consumers of approved extension permissions (lifecycle and usage hook subscribers, declared
device services, isolated broker grants, the client build query, the disabled-extension inbox,
storage's plugin list and erasure's extension history) read them through one module,
`extensions/approved-permissions.ts`, which the enforcing cutover re-implements on revision grants.
No behavior change.
