---
"@capybara-hq/kernel": patch
---

Remove `extensionHost.capacity.adaptiveCapQueuedWeightPercent`. Plan task 2.7b measured it on prod: judging the adaptive cap's dominance on demand (reserved plus queued calls) served members worse than judging it on reserved calls, so the cap keeps the reserved rule and the setting is gone. Its default was 0, so nothing changes for deployments that never set it; a value set in config is now an unknown key.
