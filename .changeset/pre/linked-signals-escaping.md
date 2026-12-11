---
"@capybara-hq/kernel": patch
---

Tool calls, held sandbox operations, push deliveries, credentialed requests, dial-in streams and the isolated child's invocations and callbacks follow their long-lived signals through listeners that end with the call. A resolved request credential now names its bounds as `sources` with a `timeoutMs` instead of returning a composite signal. The AbortSignal.any baseline is empty.
