---
"@capybara-hq/testing": minor
---

The `device-provider@2` conformance suite. `runDeviceProviderConformance(options)` registers one
`it` per case and skips, with a reason, what the provider's declarations or the harness do not
cover; `collectFailures(options)` runs the cases outside the runner and reports each outcome.

Cases: metadata refused (also against a responder), a private host refused then admitted (also
without the proxy), a loopback listener reached from a second exec, writes refused outside
`writeRoots` (also by a program), abort kills, gone, a repeated `startBackground` of a tag starts
nothing, a tag that never ran answers `unknown`, a tag that ran never answers `unknown` (also
across suspend and resume), `kill` matches whole tags only, every work call on a gone instance
throws gone, `create` on a missing file system throws `FileSystemGoneError`, owner signatures
(todo until signed approvals land), the allowlist (also without the proxy), a narrower allowlist
reaches running background work (or ends it), a narrowing call cuts open connections to hosts it
drops, and a fresh provider object never widens the instance network.

Options: `provider` (a new object per call, no shared in-memory state), `handle(provider,
{ rules })` (creates the instance with the create rules), `declarations` (read lazily from a
provider otherwise), `makeGone` (default `destroy`), `writeRoots` (`"scoped"` or `"instance"`),
`privateTarget` (with a `token`, or `{ unavailable }`), `privateRefusal`, `metadataTarget` (with a
`token`), `publicMarker` (default `Example Domain`), `heldConnection` (`url`, `openConnections`,
`closedAt`), `cutAllowanceMs` (measurement slack, at most 20 s), `policyFixture` (skips the bypass
probes: not proof of conformance) and `signing` (owner providers). A request counts as reached
only when the target's own answer comes back, so a proxy's 403 page is a refusal. Exports:
`POLICY_FIXTURE_SKIP`, `CUT_ALLOWANCE_MS`, `DEVICE_PROVIDER_BYPASS_PROBES`, and the types
`DeviceProviderConformanceOptions` and `ConformanceOutcome`.

`runDeviceServiceConformance` sends `ensureService` its `{ rules, ifRunning? }` options (new
optional fixture `rules`). Removed: `runSandboxPermissionConformance`,
`runSandboxNativeConformance` and their types.
