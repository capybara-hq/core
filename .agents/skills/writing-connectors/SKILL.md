---
name: writing-connectors
description: 'Use when changing the kernel side of connector@1 (packages/kernel/src/tools) or its SDK contract: endpointSchema, open-per-call sessions, isolated egress, auth/onUnauthorized, breaker, connectorData, preview, drift, onElicit, templates, member policies, OAuth, and fake-connector tests. Plugin authoring is in capybara-hq/plugins.'
---

# Connectors: the kernel side of `connector@1`

This skill covers what core owns: the contract as the kernel calls it, endpoint validation and the install preview, routing by the reviewed definition, drift review and the circuit breaker, elicitation resumption, resources / prompts, connector templates as the catalog checks them, OAuth and credentials, redaction, and the kernel tests on the `fake-connector` extension of `@capybara-hq/testing` (and `fake-openapi`, kind `openapi`, for the web install wizard's OpenAPI flow in `apps/web/e2e/connector-openapi-wizard.spec.ts`). **Writing a connector extension** (protocol handling, outbound request code, its tests and live acceptance) is in [writing-connectors in capybara-hq/plugins](https://github.com/capybara-hq/plugins/tree/main/.agents/skills/writing-connectors).

A connector extension connects a kind of remote service as a "connector" in an org (a remote service instance: an MCP server, an HTTP API described by OpenAPI, and so on; called an "app" before D17). The extension declares `provides: [CONNECTOR_EXTENSION_POINT]` and calls `ctx.provide(CONNECTOR_EXTENSION_POINT, connector)` in `setup`.

**Terms (D17)**:

| Term | Meaning | Example |
|---|---|---|
| connector | A remote service instance installed in an org: endpoint + auth + tool snapshot, table `connectors` | the "Docs" MCP server |
| connector extension | An extension implementing one protocol, providing the extension point `connector@1` (the extension point name is unchanged); loaded by the deployment and enabled per org | `connector-mcp`, `connector-openapi` |
| connector template | A component of a plugin (`connectors/<id>.json`): references a connector extension and presets the endpoint and auth (no credentials), the endpoint fields an org may edit and the default policies; the org supplies credentials and a connector is created | the "Lark Docs" template |
| plugin | The install unit: a bundle of at most one extension + connector templates + skills, possibly depending on other plugins (`.capybara-plugin/plugin.json`; called an "app bundle" before the 2026-10-24 rename) | Lark extension + docs template + skills |

For general extension authoring (manifest, config, multi-replica prohibitions) see `.agents/skills/writing-extensions`; for general tool rules (naming, English descriptions and errors, policy, approval) see `.agents/skills/writing-tools`. This skill covers only what is specific to connectors.

The official connector extensions are [`connector-mcp`](https://github.com/capybara-hq/plugins/tree/main/plugins/connector-mcp) (MCP over Streamable HTTP, with elicitation, prompts, resources, list_changed) and [`connector-openapi`](https://github.com/capybara-hq/plugins/tree/main/plugins/connector-openapi) (OpenAPI 3.0 / 3.1, one tool per operation, implements `inspect` and `connectorData` routing) in capybara-hq/plugins. The contract is in `packages/plugin-sdk/src/connector.ts`; a change there is an SDK change and must keep both working.

A connector extension requests endpoint URLs through `ctx.net.fetch` with the session's `orgId` (never the global `fetch`). `ctx.net` decides at request time: https by default; plain http only for an origin `http://host:port` a super admin allowed for the org, or loopback under `net.allowInsecureLoopback`; private addresses only for the endpoints a super admin allowed that org; loopback (outside that test switch) and link-local always refused. It has no `allowInsecureLoopback` of its own: the kernel's `net.allowInsecureLoopback` (tests only; lifts every loopback refusal) is the one switch, set by `testKernelConfig` / `runConfig`, and the core fakes (`fake-connector`, `fake-openapi`) use `ctx.net` the same way. With `net.httpsProxy` set, list an org's allowed internal https hosts in `net.noProxy`. A configured connector extension starts off in each org. Tests can enable it with
`enableOrgExtension(orgAdminRequest, orgId, extensionName)` from `@capybara-hq/testing`.

**stdio MCP is not supported**: connectors only connect to remote services (MCP uses Streamable HTTP). The kernel runs as multiple replicas and does not spawn local processes server-side for an org, so do not write a connector that spawns child processes; wrap a local MCP server as an HTTP endpoint first, then connect it.

**Naming (D17)**: the management surface says "connector" (HTTP `/api/v1/orgs/:orgId/connectors*`, `OrgAction` `connectors.manage` / `connectors.use`, error codes `connector.*`, tables `connectors` / `connector_tools`, column `connector_id`, `{kind:"connector", connectorId, tools}` in agent definitions). For log determinism and stored data, these places keep the old name (C27): model-visible English text (the `ToolSearch` description, tool-unavailable reasons, the resources tool descriptions and so on still say app); the event payload fields `connection_required.appId` / `appName` and `user_message.attachments[].appId` / `appName`; the secrets key `credentials:app:*`. Slugs are unchanged; tool keys are `mcp__<slug>__<tool>` (migrations 0063 and 0139 rewrote the stored `<slug>__<tool>` keys, and the kernel reads no other form).

## References

| Reference | When to open |
|---|---|
| [references/isolation-and-outbound.md](references/isolation-and-outbound.md) | Isolated tier sessions, handles, callbacks, destination-bound egress, paging, and outbound request/`secretRef`/`credentialOrigin` rules |
| [references/tools-preview-and-elicitation.md](references/tools-preview-and-elicitation.md) | `listTools`/`connectorData` routing, `inspect`/install preview, `onToolsChanged` drift, `onElicit` resumption, and optional resources/prompts |
| [references/templates-and-policies.md](references/templates-and-policies.md) | Connector templates (deferred creation, editable endpoints, setup guides/checks/drift) and member tool policies + git push policy |
| [references/oauth-and-testing.md](references/oauth-and-testing.md) | Kernel OAuth flows, token types/refusal rules, setup probes, and fake servers/connector test fixtures |

## Contract

```ts
interface Connector {
  kind: string;                 // stored in connectors.connector, e.g. "mcp", "openapi"
  endpointSchema: ZodTypeAny;   // validates the connector endpoint (called by the kernel on install / preview)
  open(args: ConnectorOpenArgs): Promise<ConnectorSession>;
  inspect?(args: { endpoint; orgId; signal }): Promise<{ authHints: AuthHint[]; operations?: ConnectorOperation[] }>;
}
interface ConnectorOpenArgs {
  endpoint: unknown;                        // already validated against endpointSchema
  orgId: string;                            // the org the session serves (pass to ctx.net.fetch)
  auth(): Promise<ConnectorCredential>;     // { secretRef? }: a one-use reference, never the value
  onUnauthorized(): Promise<void>;
  signal: AbortSignal;
  onToolsChanged?(): Promise<void>;         // optional
  onElicit?(req: ElicitationRequest): Promise<ElicitationResponse>;   // optional
}
interface ConnectorSession {
  listTools(): Promise<ToolSpec[]>;
  callTool(name, input, signal, ctx?: { spec: ToolSpec }): Promise<ToolResult>;
  listResources?(); readResource?(uri);     // optional
  listPrompts?(); getPrompt?(name, args);   // optional
  close(): Promise<void>;
}
```

Null-check every optional callback and method: an older kernel does not provide the callbacks, and an extension point the connector does not support simply has no method implemented.

## `endpointSchema`

- The kernel validates `endpoint` with it on install / preview / create (failure -> 400 `validation_failed`); `open` receives the validated value (the connector still calls `schema.parse` once to get the type).
- URLs accept http and https; the credential checks below are unchanged. Whether a URL is reachable is decided at request time by `ctx.net`, not by the schema: http works only for an org-allowed `http://host:port` origin, or loopback under `net.allowInsecureLoopback` (tests); private addresses only for the org's allowances. Write validation messages in English and state the rule.
- Endpoint config is visible to org members and **must not contain credentials**: fixed headers must not include credential headers such as `Authorization` / `Cookie` (credentials go through the connector auth settings and are stored encrypted); on install the kernel runs one more check by header name / query name / URL userinfo and rejects with 400 (`x-api-key`, `*-token`, `*-secret`, queries such as `key` / `token` / `access_token`). String fields whose top-level name is `url` or `*Url` are all checked as URLs for credentials; someone without `connectors.manage` who reads a connector sees only the URL without its query and the header names.
- Large fields (such as OpenAPI's `specText`, <= 2 MB): connector list / detail do not echo the full text of `text` / `*Text` fields, only `<field>Bytes` and `<field>Sha256`; the request body limit of the install and preview routes is raised to 6 MiB, other routes stay at 1 MiB.

## Session lifecycle: open per call

For every `listTools` (install / refresh / drift check), every tool call, and every resource or prompt read, the kernel does `open` -> use -> `close`. The connector **does not cache connections and holds no in-process session** (with multiple replicas the next call may land on another replica, so no in-process state at all). `close` should return quickly: the kernel waits at most 5 seconds, and an error only logs a warn without affecting the result. Respect `signal` (both `open`'s and `callTool`'s); the timeout is decided by the kernel's `tools.timeoutMs`, so set any SDK-built-in request timeout long enough that it does not fire before the kernel's.

## `ToolError`, `kind` and the circuit breaker

- Throw `ToolError(message)`: the message goes to the model **verbatim**, must be English and actionable (contain one of `use` / `call` / `retry` / `check` / `ask` / `pass` / `provide`; the `tool-error-actionable` check of `pnpm check`). When a preview / install fails, the same message (redacted by the injected credentials) is carried into the description of the 502 `connector.connect_failed`, so write it so admins can understand it too.
- `new ToolError(message, { kind: "unavailable" })` means the **remote is unavailable** (cannot connect, HTTP 5xx): it counts toward the connector circuit breaker. The default `kind: "error"` (bad arguments, business errors, still failing after the 401 retry, redirects, 4xx, JSON-RPC business errors) means the remote is reachable, and like an `isError` result it resets the count.
- The circuit breaker lives in the kernel (after `tools.breakerFailures` consecutive failures it opens for `tools.breakerOpenSeconds` seconds); only timeouts, transport / connection errors (exceptions that are not `ToolError`) and `kind: "unavailable"` count. The connector just throws / returns honestly.
- Throwing any other exception: the model sees only `Tool <key> failed (<ErrorName>)…`, and details go into the redacted log. For an upstream HTTP error the model gets only the status code; the body is truncated and logged as a warn.
- A result with `isError: true` means "the call succeeded but the content is an error" (such as MCP's `isError`, or an OpenAPI non-2xx body).

## Redaction is the kernel's job

Before writing events / archives, the kernel redacts connector tool results and errors (`[REDACTED]`) using the **credential values actually injected** for this call, and logs are redacted too. But the connector still must not write credentials into error messages, logs or tool results on its own: **do not echo request headers**, do not put a URL containing credentials into an error, do not `JSON.stringify` the whole request. In tests use fixtures that "echo the credential" (`echoKey`, `intercept`) to confirm nothing leaks.
