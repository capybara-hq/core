---
"@capybara-hq/kernel": minor
"@capybara-hq/capybara": patch
---

Revoking revision grant keys: the grant state and its audit change in one transaction that advances
the grant epoch, then the replica fences locally and hints the others. Each loaded instance holds a
permission lease on its revision grant that revalidates within 5 s even when the hint is lost:
revoked registrations are withdrawn, revoked `ctx` capabilities throw `ExtensionPermissionError`
and close their handles, and revoked server full access unloads the in-process generation (it
restarts isolated when the remaining grant fits). Unaffected permissions keep serving.
