---
"@capybara-hq/testing": patch
---

Isolation load `capacity` profile: a budget window judges its warm p99 only on at least 1000
isolated warm member samples (otherwise no data, a miss), and each step lengthens its steady and
burst windows to reach that at its offered connector rate (#1519).
