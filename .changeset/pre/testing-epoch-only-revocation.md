---
"@capybara-hq/testing": patch
---

`dropHints` on an isolated replica also swallows a sibling's grant revocation hint
(`fenceRevocation`), so only the grant epoch can make that replica stop serving a revoked revision,
and records every swallowed hint call (`droppedHints()` on the replica handle).
`expectStopsServing` takes `since`, a start time such as the moment the revocation request was sent.
