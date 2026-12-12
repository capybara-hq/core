---
"@capybara-hq/plugin-sdk": patch
---

`verifySignedApproval` refuses as `revoked` a statement issued up to `CLOCK_SKEW_MS` after a
revocation time or the enrollment time: a statement may be dated that far ahead, so one signed
before the cutoff can no longer pass it.
