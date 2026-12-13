---
"@capybara-hq/testing": minor
---

Replace `runSandboxPermissionConformance` and `runSandboxNativeConformance` with
`runDeviceProviderConformance(options)` for `device-provider@2`. The suite checks write roots,
private and public network access, metadata refusal, loopback, aborts, lifecycle, tagged work,
network changes during background work and across provider restarts, and signed owner approvals.
`collectFailures(options)` reports passes, failures and skips separately.

Provide a fresh `provider()` per case and a `handle(provider, { rules })` that creates the instance
with those rules and returns its handle and cleanup function. Supply a token-bearing `privateTarget`
and `metadataTarget` and a `heldConnection` server for the corresponding probes. Skips explain
which declaration or missing harness component prevented a check. The `policyFixture` option
skips confinement probes, so a policy fixture cannot establish provider conformance.

For an owner provider, create a test key with `await fakeSigningKey()`, pin `key.pinned` on the
machine and pass `signing: { key, deviceId, origin, orgId, keysEpoch }` or a function returning
that object for each handle. The suite checks forged, expired, replayed and retargeted approvals
and confirms that reusable grants still work. The package also exports `forgeApproval`,
`expireApproval` and `retargetApproval` for provider tests.

`runDeviceServiceConformance` now sends the fixture's optional `rules` to every service ensure.
