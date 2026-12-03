---
"@capybara-hq/device": patch
---

Fix host service event resend backoff resetting to the initial wait when a resend timer fires on
time or within wall-clock rounding of the previous send. Track resend eligibility by timer epoch
rather than comparing wall-clock timestamps against `Date.now() - delayMs`, and arm the resend
timer only while unacknowledged events exist.
