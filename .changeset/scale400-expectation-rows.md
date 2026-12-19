---
"@capybara-hq/testing": patch
---

scale400 admission replays the hardware-derived latency rows (#2287) from each step's recorded
calibrations and chain samples with the run's own judgement, instead of comparing them against
the fixed D3 limits.
