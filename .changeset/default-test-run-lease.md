---
"@capybara-hq/testing": patch
---

Test kernels now use the kernel default for `runtime.jobLockMs` so slow test workers can finish recording tool results. Crash recovery tests can still set a shorter lease explicitly.
