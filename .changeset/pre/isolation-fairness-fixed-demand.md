---
"@capybara-hq/testing": patch
---

Isolation load `capacity` profile: the fairness phase's heavy principal is a real heavy user at a
fixed demand (`load.heavy.fairnessRate`, 50 calls/s; `--heavy-rate` for a business scenario)
instead of a closed loop, per the maintainer ruling of 2026-12-18 (#1519). The report states the
demand and flags a comparison whose control rose over 20% as invalid.
