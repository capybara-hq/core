---
"@capybara-hq/kernel": patch
---

A replica that stops during a `usage.report` delivery now puts the job straight back to waiting, where another replica takes it at once. It used to move the job to the delayed set due "now", which runs only after a worker promotes it: with the other replica busy, the delivery could wait about a minute.
