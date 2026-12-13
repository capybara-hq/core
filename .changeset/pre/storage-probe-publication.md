---
"@capybara-hq/kernel": patch
---

Keep an isolated object store available when a successful grant recheck spans publication of the same generation during reload. A denial or a stale grant epoch still fences the lane.
