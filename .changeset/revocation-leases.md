---
"@capybara-hq/kernel": minor
"@capybara-hq/capybara": patch
---

Revoking revision grant keys: the grant state and its audit change in one transaction that advances
the grant epoch, then the replica fences locally and hints the others. Each loaded instance holds a
permission lease on its revision grant that recomputes its decision within 5 s even when the hint is
lost. Until the enforcing cutover the decision is computed and reported only (logs and the
Partially revoked view); the legacy approval path keeps governing, and nothing is refused,
withdrawn or unloaded.
