---
"@capybara-hq/kernel": patch
---

Jobs handed back to their queue at once now go straight to waiting, where any replica takes them: a `usage.report` delivery, an eval case or a channel delivery stopped by shutdown, and a run that is interrupted or stopped by shutdown. They used to move to the delayed set due "now", which runs only after a worker promotes it: with the other replica busy, a job could wait about a minute. Requeues with a real delay (lock busy, quota full, plugin pending) are unchanged.
