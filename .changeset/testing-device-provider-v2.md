---
"@capybara-hq/testing": minor
---

The `device-provider@2` conformance suite: `runDeviceProviderConformance` registers one `it` per
case (metadata refused, a private host refused then admitted, a loopback listener reached from a
second exec, writes refused outside `writeRoots`, abort kills, gone, owner signatures (todo until
signed approvals land), the allowlist), skipping with a reason what the provider's declarations or
the harness do not cover; `collectFailures` runs the cases outside the runner and reports each
outcome. `runDeviceServiceConformance` sends `ensureService` its `{ rules, ifRunning? }` options
(new optional fixture `rules`). Removed: `runSandboxPermissionConformance`,
`runSandboxNativeConformance` and their types.
