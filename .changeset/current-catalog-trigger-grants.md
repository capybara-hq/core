---
"@capybara-hq/kernel": patch
---

Remove the release-candidate startup template connector reconciliation, directed event sweep replay, and sandbox tier grant handling. Keep queued connector convergence, transactional directed dispatch, and current automation grant rules.

Report refused directed routing to the source plugin through the transactional `offer_declined` notice with reason `undelivered`.
