---
"@capybara-hq/kernel": patch
---

Return recorded model and effort IDs on the owner's external conversation detail so the composer can show launch choices when device defaults change.

Include the optional client message ID on new external conversation events so the Web client can reconcile interrupted sends without changing target delivery.

Distinguish a revoked local mode from an active decision on owner detail reads so it can be confirmed again after the previous session stops.
