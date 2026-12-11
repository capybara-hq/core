---
"@capybara-hq/kernel": patch
---

New hot, platform-only setting `extensionHost.capacity.adaptiveCapQueuedWeightPercent` (0–100, default 0): how much a principal's queued calls count when the adaptive in-flight cap judges which principal dominates an isolated extension. At 0, the default, dominance is judged on reserved calls only, exactly as before; at 100 on reserved plus queued calls (demand). For the 2.7b fairness measurement.
