---
"@capybara-hq/testing": patch
---

`@capybara-hq/testing/isolation` runs two isolated replicas: `startIsolatedDualReplica` starts two
kernels in child processes on one database, Redis and isolation stack, with the isolated-only
grants, no fixture trust or auto-approval, and `expectIsolated` asserted in each child. The
isolation test seams reach a child as JSON in the replica runner's start IPC message, never through
config, environment or argv. Each replica handle offers `executionTier`, `expectIsolated`,
`fenceGrant`, `dropHints` and `revokeGrant` (the admin route); `expectStopsServing` waits until a
replica stops serving a plugin. New fixture `isolation-push`, a brokered push provider for the
admission and net seams.
