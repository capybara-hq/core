---
"@capybara-hq/testing": patch
---

Limit isolation comparisons to seven model streams per replica and invalidate both model
measurements when the control first delta exceeds four pacing intervals, even under heavy load.
