---
"@capybara-hq/kernel": patch
---

Record device commands before dispatch and recover their results by tag. Keep cancellations
owed until the original device confirms an exact stop. Preserve outstanding work across the
upgrade and never replay commands or file writes with an uncertain outcome.
