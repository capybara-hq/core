# Authoring: extension point device-provider

<!-- generated:extension-point -->
- Name: `device-provider` (a ref is `device-provider@<major>`)
- Provides devices (an instance plus kept files) agents run commands in: containers, microVMs, connected machines.
- Providers: several
- Enabled per org: yes
- The kernel resolves and invokes implementations.
<!-- /generated -->

Contract: DeviceProvider (`device-provider.ts`)

The kernel accepts only `device-provider@2`. Several providers may load together. Each device
keeps the provider that made it and a file system that outlives its instances.

- Declare `owner`, `outsideSandbox`, `privateHosts`, `egressAllowlist` and `hostServices` in
  `declarations`. Both `outsideSandbox` and `hostServices` require `owner`.
- Implement `createFileSystem`, `destroyFileSystem`, `destroyFileSystemByName`, `create`, `resume`,
  `suspend`, `destroy` and `destroyByName`. Throw `FileSystemGoneError` if `create` finds the files
  missing. Destroying an instance keeps its files.
- Enforce `OperationRules` on `exec`, `startBackground`, `readFile`, `writeFile` and `stat`.
  A write outside `rules.writeRoots` throws `SandboxScopeDeniedError`. Commands run concurrently.
  An abort must kill the command and its process tree. Address `backgroundStatus`,
  `backgroundTail` and `kill` by tag.
- Apply the latest public network rules across the instance. Apply them on `create`, `resume` and
  `ensureService` before processes connect. Keep metadata closed and loopback open inside the
  instance. Report refused and reached private hosts in `ExecResult.network`.
- On an owner device, verify `rules.approvals` with `verifySignedApproval` against keys pinned on
  the machine. Refuse missing or invalid required authority with `approval_signature_invalid`.
  Report an invalid remembered private-host proof and remove access that depends on it.
- Implement `report(device, signal)` for display. An optional project picker uses `list` and
  `scan`. Throw `ProjectPathRefusedError` when the directory cannot be served.

See `extensions` for the rules every extension follows.
