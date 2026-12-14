---
"@capybara-hq/testing": minor
---

Replace `runSandboxPermissionConformance` and `runSandboxNativeConformance` with
`runDeviceProviderConformance(options, expectedSkips = [])` for `device-provider@2`. The suite
checks write roots, private and public network access, metadata refusal, loopback, aborts,
lifecycle, tagged work, network changes during background work and across provider restarts,
and durable cancellation. Protocol 9 removes the owner signing option and `fakeHostVerifySocket`.

Use `deviceExecTag(Date.now(), randomUUID())` for each command. Both start methods must
refuse UUIDv4, malformed and far-future tags before running anything. Keep the UUIDv7 stable
for status, tail and kill. Before evicting a completed record, a provider must persist a
monotonic watermark through its issue time. A missing tag at or below that watermark returns
`too_old`. Its outcome is uncertain and it must never run again. Return `unknown` only with proof
the command never started.

`kill` accepts up to 1,000 whole tags. Only `stopped` acknowledges a command can never
start or continue. Persist cancellations for unseen tags too. A retry after a lost reply
must still acknowledge them after restart. Report live commands stopped on this call in
`killed`.

Pin all five expected capabilities in `options.declarations` independently of the provider.
The helper registers only applicable tests and checks every provider against that profile.
Unexpected skips fail. For a job with a known environment gate, pass the exact list of
`{ name, reason }` entries as the second argument. Stale entries and changed reasons fail too.
The separate `collectFailures(options)` helper reports `passed`, `failed`, `skipped`, `residuals` and
`inapplicable` for custom runners.

Provide a fresh `provider()` per case and a `handle(provider, { rules })` that creates the instance
with those rules and returns its handle and cleanup function. Supply token-bearing `privateTarget`
and `metadataTarget` controls and a `heldConnection` server for the corresponding probes.
The metadata responder must return a 2xx and its exact token. For an isolated responder,
`metadataTarget.control()` can supply the harness GET result as `{ status, body }`. The
direct allowlist probe checks `example.org` on port 80 by default. A harness may supply a public
`directPublicTarget` outside the allowlist with a known token. The `policyFixture` option
skips confinement probes, so a policy fixture cannot establish provider conformance.

The E2B harness must supply `makeGone` that destroys the entire file system and VM.
The suite checks that subsequent kills acknowledge every requested tag on the original
and restarted providers. Other providers must still throw `SandboxGoneError`.

The E2B harness alone supplies `e2b: { assertPaused, reportResidual }` in place of
`metadataTarget`. Its `assertPaused(handle)` independently checks that cancellation leaves
the VM paused. Live kills remain owed until resume, when they must settle before work.
The suite reports the named residual through `reportResidual(name)` in a separate hook.
The collector lists it in `residuals`. It counts toward neither passes nor skips.

E2B metadata service reachable, returns 401 without a token; full isolation not claimed
([plugins#521](https://github.com/capybara-hq/plugins/issues/521)). Only that status with
an empty body is accepted. Docker and local devices must keep metadata closed.

`runDeviceServiceConformance` now sends the fixture's optional `rules` to every service ensure.
