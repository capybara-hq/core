---
"@capybara-hq/testing": patch
---

`@capybara-hq/testing/isolation` runs two isolated replicas: `startIsolatedDualReplica` starts two
kernels in child processes on one database, Redis and isolation stack, with the isolated-only
grants, no fixture trust or auto-approval, and `expectIsolated` asserted in each child. The
isolation test seams reach a child as JSON in the replica runner's start IPC message, never through
config, environment or argv. Each replica handle offers `executionTier`, `expectIsolated`,
`fenceGrant` (also after `dropHints`), `dropHints` and `revokeGrant` (the admin route, as a super
admin the harness creates on the first call with a random password it never exposes);
`expectStopsServing` waits until a replica stops serving a plugin. The `net` seam takes
`hostname:port` -> `{ address, port }` entries for fakes on random ports. New fixture
`isolation-push`, a brokered push provider for the admission and net seams (a message containing
`undeclared` names an origin no endpoint declares); `isolation-trigger-source` gains a UI action
that posts an inbox item (a public way to make a pushing event). `createLocalAccount` takes an
optional `password`.
