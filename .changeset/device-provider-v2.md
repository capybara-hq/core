---
"@capybara-hq/plugin-sdk": minor
---

Replace `device-provider@1` with `device-provider@2`. Plugins must declare `owner`,
`outsideSandbox`, `privateHosts`, `egressAllowlist` and `hostServices`. The SDK checks them with
`assertDeviceProviderDeclarations`. Both `outsideSandbox` and `hostServices` require `owner`.

Pass `OperationRules` on `create`, `resume`, `ensureService`, `exec`, `startBackground`, `readFile`,
`writeFile` and `stat`. Host starts carry approvals in `opts.rules.approvals`. Host calls still
carry `opts.approvals`. Use tags with `backgroundStatus`, `backgroundTail` and `kill`. Use
`ExecActor`, `parseExecRequest` and `parseExecResult` for command attribution and validation.
Managed background launches carry their task id, output path and retention deadline.
A signed outside-sandbox start binds its output path and retention deadline.

Remove the operation-scoped APIs, permission support reports, instance network limits and
updates, broad kills, service loopback grants on provider calls, `DeviceReport.changeHint`,
the staged sandbox runtime sources and the Python write policy. The SDK keeps the TypeScript
deny tables, consent and refusal helpers, and the signed operation delivery contract.
