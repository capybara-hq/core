---
"@capybara-hq/plugin-sdk": minor
---

Device protocol 8 (`@capybara-hq/plugin-sdk/device-protocol`) maps `device-provider@2` one to one.
`DEVICE_PROTOCOL_VERSION` is 8. The request ops are `exec`, `backgroundStart`, `backgroundStatus`,
`backgroundTail`, `kill`, `readFile`, `writeFile`, `stat`, `list`, `scan`, `create`, `resume`,
`suspend` and `destroy`; the work ops carry `rules` (an owner device's: write roots and an open
public network), and so do `create` and `resume`. `parseOpResult` covers every op and refuses
unknown result keys, and `DEVICE_SERVICE_OPS` / `isDeviceServiceOp`
name the device service bodies. Removed: `DeviceOperation`, `parseOperationResult`, the scoped
`prepare*` / `browse*` / `background*` references, `revokeOperation`, `bindInstance`,
`killTagged`, `killAll` and `stop`, `parseSandboxPermissionSupport`, `MAX_NETWORK_BLOCKED_HOSTS`,
and the hello's `permissionSupport`, `instanceGeneration` and `runtimeIdentity`. A machine on
protocol 7 is refused and must be updated.
