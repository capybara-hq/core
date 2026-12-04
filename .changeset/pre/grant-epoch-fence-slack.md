---
"@capybara-hq/capybara": patch
"@capybara-hq/kernel": patch
---

The grant epoch fences in-flight isolated grants at 4 s instead of exactly at the 5 s revocation
bound, leaving 1 s for timer and event-loop lag under load; `extensionHost.capacity.grantEpochMaxAgeMs`
now accepts at most 3500 ms.
