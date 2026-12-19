---
"@capybara-hq/kernel": patch
---

An isolated child's conversation target calls and org UI actions and queries can now run
`ctx.deviceAccess.personalDevices`, `ensureHostService` and `hostRequest`. The child names the
person by a reference that is valid for that invocation only, and the host runs the revision's own
`ctx.deviceAccess` with the kernel's original person handle. `personalDevices` reads only the
invocation's own person. `stopHostService`, tool-scope host calls and these methods outside such an
invocation stay refused. Under the isolation test seam, the boot check of a config-declared archive
leaves its host services' device realm to activation, which reads the live grant.
