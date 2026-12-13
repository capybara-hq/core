---
"@capybara-hq/plugin-sdk": minor
---

Replace `device-provider@1` with `device-provider@2`. Plugins must declare `owner`,
`outsideSandbox`, `privateHosts`, `egressAllowlist` and `hostServices`. The SDK checks them with
`assertDeviceProviderDeclarations`. Both `outsideSandbox` and `hostServices` require `owner`.

Pass `OperationRules` on `create`, `resume`, `ensureService`, `exec`, `startBackground`, `readFile`,
`writeFile` and `stat`. Keep `outsideSandbox` off file and lifecycle calls.
File proofs must cover a listed write root or private host. Omit empty approval lists. Lifecycle
and service rules carry no approvals. Host starts and host calls carry their own authority in
`opts.approvals`. Use tags with `backgroundStatus`, `backgroundTail` and `kill`. Use
`ExecActor`, `parseExecRequest` and `parseExecResult` for command attribution and validation.
Generate each new command tag with `deviceExecTag(Date.now(), randomUUID())`.
Providers must reject non-UUIDv7 tags at start and can read the timestamp with
`deviceExecTagTime`. A command outside retained history has status `too_old`.
Treat that outcome as uncertain and never run the command again.
Managed background launches carry their task id, output path and retention deadline.
A signed outside-sandbox start binds its output path and retention deadline.

Remove the operation-scoped APIs, permission support reports, instance network limits and
updates, broad kills, service loopback grants on provider calls, `DeviceReport.changeHint`,
the staged sandbox runtime sources and the Python write policy. The SDK keeps the TypeScript
deny tables, consent and refusal helpers, and the signed operation delivery contract.

Update dial-in machines and providers together to `capybara-device/9`. Use `parseDeviceFrame`
for request bodies and `parseOpResult` for typed results. The wire uses operation rules and
tagged commands. It retains signed operations, key revisions, consent, signature refusals,
keep-awake settings and write-merge reports. It removes scoped operations, instance binding
and the hello's permission support and runtime identity fields. Older protocols are refused.
