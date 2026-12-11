# Authoring: extension point device-provider

<!-- generated:extension-point -->
- Name: `device-provider` (a ref is `device-provider@<major>`)
- Provides devices (an instance plus kept files) agents run commands in: containers, microVMs, connected machines.
- Providers: several
- Enabled per org: yes
- The kernel resolves and invokes implementations.
<!-- /generated -->

Contract: DeviceProvider (`device-provider.ts`)

The kernel accepts only `device-provider@2` (a plugin declaring `@1` fails to load); several providers may be loaded side by side and each device keeps the provider that made it. A device is one instance plus a file system that outlives it. Declare `declarations` (`owner`, `outsideSandbox`, `privateHosts`, `egressAllowlist`, `hostServices`; `outsideSandbox` and `hostServices` require `owner`, checked by `assertDeviceProviderDeclarations`). Implement the file system (`createFileSystem`, `destroyFileSystem`, `destroyFileSystemByName`), the instance on it (`create`, which throws `FileSystemGoneError` when the file system is gone instead of making an empty one; `resume`, `suspend`; `destroy` and `destroyByName`, which drop the instance and keep the files), and the work: `exec`, `startBackground`, `backgroundStatus`, `backgroundTail`, `kill` by tag, `readFile`, `writeFile` and `stat`. Every work call carries `rules` (`OperationRules`: write roots, private hosts, public network); enforce them, close cloud metadata for the whole instance, keep loopback open inside it, and report refused and reached private hosts in `ExecResult.network`. `create`, `resume` and `ensureService` carry `rules` too: the public network you apply to the whole instance is the latest rules' one, never wider, and nothing public is reachable before any rules arrive. A write outside `rules.writeRoots` throws `SandboxScopeDeniedError`. Several conversations share one instance, so the work methods run concurrently. Implement `report(device, signal)`, which answers a `DeviceReport` (revision, description, home, limits, reset) shown to people. A `projects` call may throw `ProjectPathRefusedError` with a reason when a directory is not yours to serve. Aborting a command must kill it. Locking, suspension timing and destruction are the kernel's job, not yours.

See `extensions` for the rules every extension follows.
