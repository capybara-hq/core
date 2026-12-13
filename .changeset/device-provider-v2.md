---
"@capybara-hq/plugin-sdk": minor
---

Replace `device-provider@1` with `device-provider@2`. Plugins must declare `owner`,
`outsideSandbox`, `privateHosts`, `egressAllowlist` and `hostServices`. The SDK checks them with
`assertDeviceProviderDeclarations`. Both `outsideSandbox` and `hostServices` require `owner`.

Pass `OperationRules` on `create`, `resume`, `ensureService`, `exec`, `startBackground`, `readFile`,
`writeFile` and `stat`. Keep `outsideSandbox` off file and lifecycle calls.
On owner devices, enforce machine consent and local restrictions. Host starts require local
consent for the service and its files.

Use tags with `backgroundStatus`, `backgroundTail` and `kill`. Use `ExecActor`,
`parseExecRequest` and `parseExecResult` for command attribution and validation.
Generate each new command tag with `deviceExecTag(Date.now(), randomUUID())`.
Providers must reject non-UUIDv7 tags at start and can read the timestamp with
`deviceExecTagTime`. A command outside retained history has status `too_old`.
Treat that outcome as uncertain and never run the command again. It cannot confirm a stop.
Return both `killed` and `stopped` from `kill`. Report live kills in `killed` and durable
cancellation in `stopped`. Persist cancellation even for unseen tags, and acknowledge the
same stops on retry. Check both lists against the requested tags for the same instance.
Managed background launches carry their task id, output path and retention deadline.

Remove the operation-scoped APIs, permission support reports, instance network limits and
updates, broad kills, service loopback grants on provider calls, `DeviceReport.changeHint`,
the staged sandbox runtime sources and the Python write policy. The SDK keeps the TypeScript
deny tables, consent and refusal helpers.

Update dial-in machines and providers together to `capybara-device/9`. Use `parseDeviceFrame`
for request bodies and `parseOpResult` for typed results. The wire uses operation rules and
tagged commands. It retains consent, keep-awake settings and write-merge reports. Remove
signed operations, keys, key revisions, signature refusals, approval fields and service
verification frames. Remove scoped operations, instance binding and the hello's permission
support and runtime identity fields. Older protocols are refused.
