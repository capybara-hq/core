---
"@capybara-hq/kernel": patch
---

A forced OAuth refresh after a 401 is skipped while the stored token is the refused one and was
obtained less than 60 s ago, on every replica: the call fails with an actionable error (reconnect
the account if it persists) and one warning, instead of refreshing again. Expiry-driven renewal is
unchanged. A connector's `onUnauthorized` without a 401 now warns once per operation.
