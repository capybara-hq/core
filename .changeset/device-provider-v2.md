---
"@capybara-hq/plugin-sdk": minor
---

`device-provider@2` replaces `device-provider@1`, with no overlap: the registry lists only major 2,
and a plugin declaring `@1` fails to load. A provider declares static `declarations` (`owner`,
`outsideSandbox`, `privateHosts`, `egressAllowlist`, `hostServices`; checked by
`assertDeviceProviderDeclarations`, where `outsideSandbox` and `hostServices` require `owner`) and
implements `exec(h, req, signal)` with an `ExecRequest` that carries the call's `OperationRules`,
`startBackground` / `backgroundStatus` / `backgroundTail` and `kill({ tags })` by tag, and
`readFile` / `writeFile` / `stat` under the same rules (a write outside `rules.writeRoots` throws
`SandboxScopeDeniedError`). `create`, `resume` and `ensureService` take `rules` too: the instance's
public network is the one from the latest rules the provider received, applied before any process
in the instance can connect, and a narrowing call terminates open connections it no longer allows.
New `parseExecRequest` (env capped at `EXEC_ENV_MAX_ENTRIES`) and `parseExecResult` (`ExecResult.network` is
the `ExecNetworkReport`, capped at `EXEC_NETWORK_REPORT_MAX` per list; new `writeRefused`),
`ExecStatus`, `ExecTail`, `DEVICE_BACKGROUND_TAIL_MIN_BYTES` / `DEVICE_BACKGROUND_TAIL_MAX_BYTES`; `SandboxActor` is renamed
`ExecActor`. `SandboxLimits` carries resources only (`cpu`, `memoryMb`, `diskMb`,
`maxCommandSeconds`), no `network`. Removed: `device-operation.ts` (operation scopes, `prepare`,
`browse`, `revokeOperation`, background references, `SandboxPermissionSupport`,
`SandboxPermissionUnsupportedError`, `SandboxScopeValidationError` and their parsers; the kept
errors and `PermissionProfile` move to `device-provider.ts`, and `SandboxWorkUnsettledError` now
extends `Error`), `permissionSupport`, `operation`, `background`, `networkAllowlist`,
`limitsApplyAt`, `update`, `appliedNetwork`, `killAll`, `killTagged`, `concurrentExec` and
`sessionIsolation` from `DeviceProvider`, `DeviceReport.changeHint`, `NetworkBlockedHost`,
`ensureService`'s `loopbackPorts` option, `DeviceServiceNetwork` and `parseLoopbackPorts`, the sandbox runtime sources (`SANDBOX_RUNTIME_SOURCE`) and
`SANDBOX_WRITE_POLICY_PYTHON`.
