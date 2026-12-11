---
"@capybara-hq/testing": minor
---

The `device-provider@2` conformance suite: `runDeviceProviderConformance` registers one `it` per
case (metadata refused, a private host refused then admitted, a loopback listener reached from a
second exec, writes refused outside `writeRoots`, abort kills, gone, owner signatures (todo until
signed approvals land), the allowlist, and the instance network: a narrower allowlist reaches
running background work, a narrowing call cuts open connections to hosts it drops (with the
harness's `heldConnection`), and a fresh provider object never widens it), skipping with a
reason what the provider's declarations or the harness do not cover. Bypass probes (a program's
own write, `curl --noproxy`, a raw TCP connect; `DEVICE_PROVIDER_BYPASS_PROBES`) need real
confinement: a policy test fixture runs with `policyFixture: true`, which skips them, and such a
run is not proof of conformance. A request counts as reached only when the target's own answer
comes back (the `token` of `privateTarget` and `metadataTarget`, `publicMarker` for example.com /
example.org), so a proxy's 403 page is a refusal. Optional `metadataTarget` checks the metadata
refusal against a harness responder.
The `handle` harness receives the create rules (`handle(provider, { rules })`). `collectFailures`
runs the cases outside the runner and reports each outcome. `runDeviceServiceConformance` sends
`ensureService` its `{ rules, ifRunning? }` options (new optional fixture `rules`).
Removed: `runSandboxPermissionConformance`, `runSandboxNativeConformance` and their types.
