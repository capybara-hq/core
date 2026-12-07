---
"@capybara-hq/kernel": patch
---

Report isolation degradation by replica to super admins. A queued trigger event
can wait up to two minutes from ingestion for a worker with isolation and the
required grant without spending its retry budget on replica-local isolation
failures. Synchronous calls continue to return an unavailable response when
the receiving replica cannot provide isolation.
