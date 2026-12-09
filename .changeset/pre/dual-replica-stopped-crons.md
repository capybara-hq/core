---
"@capybara-hq/testing": patch
"@capybara-hq/kernel": patch
---

Add the `stoppedCrons` test seam to the dual-replica harness: each replica stops the named cron jobs after it starts (through the kernel's `stopCronJobs`) and lists them on its handle, for tests that run those jobs themselves.
