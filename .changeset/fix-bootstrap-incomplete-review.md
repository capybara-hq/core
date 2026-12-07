---
"@capybara-hq/kernel": patch
---

Report an incomplete offline bootstrap review (listing unavailable pin names and the `capybara bootstrap review` command) in `BootstrapReviewService.atStart` instead of logging a misleading stale-preseed warning.
