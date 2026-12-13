---
"@capybara-hq/testing": minor
---

Replace `runSandboxPermissionConformance` and `runSandboxNativeConformance` with
`runDeviceProviderConformance(options, expectedSkips = [])` for `device-provider@2`. The suite
checks write roots, private and public network access, metadata refusal, loopback, aborts,
lifecycle, tagged work, network changes during background work and across provider restarts,
and signed owner approvals.

Use `deviceExecTag(Date.now(), randomUUID())` for each command. Both start methods must
refuse UUIDv4, malformed and far-future tags before running anything. Keep the UUIDv7 stable
for status, tail and kill. Before evicting a completed record, a provider must persist a
monotonic watermark through its issue time. A missing tag at or below that watermark returns
`too_old`. Its outcome is uncertain and it must never run again. Return `unknown` only with proof
the command never started. Keep approval replay protection independent of tag retention.

Pin all five expected capabilities in `options.declarations` independently of the provider.
The helper registers only applicable tests and checks every provider against that profile.
Unexpected skips fail. For a job with a known environment gate, pass the exact list of
`{ name, reason }` entries as the second argument. Stale entries and changed reasons fail too.
The separate `collectFailures(options)` helper reports `passed`, `failed`, `skipped` and
`inapplicable` for custom runners.

Provide a fresh `provider()` per case and a `handle(provider, { rules })` that creates the instance
with those rules and returns its handle and cleanup function. Supply token-bearing `privateTarget`
and `metadataTarget` controls and a `heldConnection` server for the corresponding probes. The
direct allowlist probe checks `example.org` on port 80 by default. A harness may supply a public
`directPublicTarget` outside the allowlist with a known token. The `policyFixture` option
skips confinement probes, so a policy fixture cannot establish provider conformance.

For an owner provider, create a test key with `await fakeSigningKey()`, pin `key.pinned` on the
machine and pass `signing: { key, deviceId, origin, orgId, keysEpoch }` or a function returning
that object for each handle. The suite checks forged, expired, replayed and retargeted approvals
and confirms that reusable grants still work. The package also exports `forgeApproval`,
`expireApproval` and `retargetApproval` for provider tests.

`runDeviceServiceConformance` now sends the fixture's optional `rules` to every service ensure.
