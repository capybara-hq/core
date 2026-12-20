---
name: writing-connectors
description: 'Use when changing the kernel side of connector@1 (packages/kernel/src/tools: connectors, preview, drift, elicitation, OAuth, redaction) or the contract in the SDK: the terms "connector / connector extension / connector template", no stdio MCP support, endpointSchema validation and the credential checks, the per-call open / close session lifecycle, auth() before every request and a single onUnauthorized retry, ToolError kind and the circuit breaker, connectorData and routing by the reviewed definition (ctx.spec), inspect and the install preview, onToolsChanged and drift checks, onElicit and elicitation resumption, resources / prompts, connector templates and their setup guides (guide_ack, the token endpoint probe), OAuth and credentials, redaction, and kernel tests with the fake-connector / fake-openapi extensions and startFakeMcpServer / startFakeOpenApiServer / startFakeOAuthServer. To write a connector extension (connector-mcp, connector-openapi) see writing-connectors in capybara-hq/plugins.'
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

## On the isolated tier (plan task 3.2d)

Catalog 12 marks `connector@1` isolatable. A connector runs isolated on a ready host when
no other declaration forces server full access. The legacy `connectorFixture` flag is a no-op.

- **Static shape.** The child registers `kind`, `inspect` and the endpoint schema as JSON Schema
  (`connectorEndpointJsonSchema`, descriptor `connector` in `isolated/child-connector.ts`). The
  kernel compiles it to the bounded subset (`isolatedEndpointSchema` in `isolated/admission.ts`:
  string maps and the credential-origin mark; refinements stay in the child, which parses the
  endpoint again at `open`) and reads the credential origins from the registered JSON Schema
  (`registerConnectorEndpointJsonSchema`).
- **Pinned sessions.** A session lives in the child that opened it. `open` admits a **session
  lease** (`IsolatedLanes.leaseSession`): one serving slot on one lane, held across the session's
  calls, so the lane is not idle-reaped or evicted under it; it ends at the parent operation's
  deadline (at most 60 s), on `close`, and at once when the lane stops, dies, is revoked or the
  revision retires: then every call fails `closed` (no silent reopen). Each call (`open`, a list
  page, `callTool`, `readResource`, `getPrompt`, a result chunk, `close`, `inspect`) is its own
  invocation (`IsolatedLanes.invokeOn`) with its own preflight, grant check, deadline and database
  lease; the lease holds the slot and its call budget, never a connection or broker authority.
- **Handles.** The child keeps sessions per lane under a 32-byte handle bound to the lane and the
  org; another lane does not know it, another org is refused, and it expires after 60 s. The child
  closes every session when its lane closes.
- **Callbacks.** `open` sends kernel-issued, session-bound IDs for `auth`, `onUnauthorized` and,
  only when the kernel provides them, `onElicit` and `onToolsChanged`; the child wraps each back into
  a function that makes the broker call `connector.callback`. The kernel runs it only as a broker
  call of a live call of that session (`isolated/connector-adapter.ts`): a forged, stale or foreign
  ID, or one after its call ended, is refused. `auth` answers only a `ccr_` reference (the kernel
  keeps the injection, as in process). A kernel callback's own error (a missing credential, a
  disabled connector, an elicitation to ask) is what the call fails with, unless the plugin turned
  it into a ToolError.
- **References stay in their session; the lane is the boundary.** The broker claims a `ccr_`
  reference only for a call of the session whose `auth` issued it (defense in depth). The real
  boundary for personal credentials is the lane: one child serves every session of one org and one
  extension, so a hostile child could carry what one user's session returned into another user's
  session of the same org. Never treat sessions of one lane as isolated from each other.
- **Egress is destination-bound (#1519).** A connector extension declares no network hosts; the
  broker lets a broker `net.fetch` of a live call of a session (and of an `inspect`) reach the
  exact origins of the endpoint's URL fields: the `credentialOrigin()` fields and the other
  `format: "uri"` fields (`z.url()`; OpenAPI's `specUrl`). The kernel computes them once per
  session with the SDK's `connectorEndpointOrigins`, over the registered endpoint JSON Schema and
  the endpoint it opened the session with (`EndpointDestinations` in `isolated/connector-adapter.ts`;
  the check is `IsolatedConnectorCallScope.reaches` in the broker's `authorize`). Anything else (a
  call that ended, an invocation that is no connector call, another scheme, port or subdomain, an
  OpenAPI document's `servers`) is refused unless the revision declares the host or the org trusts
  the origin; the broker logs one warning per invocation (`plugin`, `orgId`, `host`; never a path,
  query or endpoint value), and the call fails with a ToolError naming the host and the endpoint
  field to set (`set baseUrl`), unless the plugin threw its own ToolError. A `ctx.net` refusal of
  an allowed origin (a private or metadata address, plain http) is reported the same way, with
  `ctx.net`'s reason. The binding decides only the destination: `ctx.net`'s rules all still apply,
  so an administrator's internal endpoint still needs the org's private-host allowance. Since the
  endpoint decides the destinations, writing one widens the org's egress: only a person does it in
  a web session. An API token or the Platform tool gets 403
  `connector.destination_widening_not_allowed` for a custom create (`POST …/connectors` is a
  `human-only` Platform exclusion; `connectors.preview` hands the person the install wizard
  prefilled), and for an update or a template connector whose endpoint moves the destination
  (`destinationChanged`, `templateEndpointMoves`; headers alone do not), refused before the card.
  The warning's host is cut by `loggedHost` (registrable domain plus one label, at most 253
  characters). A `format: "uri"` inside a union branch is no destination field. Tests:
  `isolated-connector-destinations.test.ts` (unit) and `isolated-connector.test.ts` (end to end,
  https through TLS fronts, the real check; never mock `network`).
- **Paging and results** (`isolated/codecs/connector.ts`). The plugin keeps returning whole arrays;
  the child caches each list per handle (stable pages within one listing) and the kernel pulls
  pages that fit one Control frame, checks every entry and refuses a list past
  `CONNECTOR_LIST_LIMITS` with an actionable ToolError. A result too large for one reply is read in
  128 KiB chunks (at most 16 MiB). A plugin's ToolError crosses as its message and kind.

## Rules for outbound requests

- **Call `auth()` before every request** and pass its `secretRef` to `ctx.net.fetch(url, init, { orgId, secretRef })`; do not fetch it once at session start and reuse it (a reference is spent by one request, and credentials may refresh). `{}` (no `secretRef`) means the connection authenticates with nothing. The token or key never reaches connector code, on either tier: the kernel keeps the injection (`AuthInjection`, `tools/credentials.ts`) and `ConnectorReferences` (`tools/connector-references.ts`, process-local, tied to the operation on this replica) issues a reference (`ccr_` + 32 random bytes) bound to the connector's plugin, the org, the operation's signal and the credential origins, valid until the operation's deadline and at most 60 s. The shared adapter `connectorAuth` builds `auth` for every kernel caller (the pipeline, drift / listing, connector content) over each caller's own cached injection, so the `injected` list for result redaction and the 401 `stale` logic are unchanged.
- **Credential origins.** Only endpoint fields the connector marks with `credentialOrigin()` (zod meta `{ credentialOrigin: true }`; MCP's `url`, OpenAPI's `baseUrl`, never `specUrl`) receive credentials; the kernel reads the mark only through the SDK (`connectorEndpointJsonSchema`, `credentialOrigins`, `credentialOriginFields`) and takes the exact `URL.origin` of each marked http(s) value. A claim matches scheme, host and port exactly (no suffix or subdomain match). A connection with credentials whose endpoint sets no such value gets a ToolError naming the fields to set (`This connection has credentials but its endpoint sets no credential origin: set baseUrl.`).
- **What `ctx.net` does with a reference** (`ctx/net.ts`, in process; the isolated broker claims the same references for its revision's extension and the invocation's org and hands `ctx.net` the injection): claims it (spent whatever follows), requires an org, the exact origin, no URL user info and none of the plugin's own `authorization` / cookie / `host` / `forwarded` / `x-forwarded-host` headers; https, or plain http only where `safeFetch` allows it for the org (an `http://host:port` origin allowance, or loopback under `net.allowInsecureLoopback` for in-process instances); sets the injection's headers (overwriting same-named ones) and query parameters; refuses redirects; strips every injected value (header values, the token after `Bearer` / `Basic`, query values and their encodings) from the response headers and body; transport errors are generic.
- **On 401, call `onUnauthorized()` once and retry once with a fresh `auth()`**; if it is still 401, throw `ToolError("Authentication failed for this app; ask the user to reconnect it.")`. Do not loop; do not retry other errors inside the extension either: retry and the circuit breaker belong to the kernel. The kernel enforces it (`connectorAuth`, both tiers): `onUnauthorized` refreshes only after a request with one of the operation's references got a 401 on the kernel's request path (`ctx.net` reports the status to the issuer), and at most once per operation; a call without such a 401 only logs a warning, and later calls use the credential as it stands. So connector code, an isolated child above all, cannot make the kernel refresh an OAuth token at will.
- **Do not follow redirects** (`fetch(…, { redirect: "manual" })`, any 3xx is an error): following would carry the request body to another origin (a credentialed request refuses every redirect in `ctx.net` anyway). Fetching a remote description document (OpenAPI's `specUrl`) also carries no credentials and follows no redirects.
- Reject any outbound address that is not https (loopback excepted), including server addresses declared in documents.
- Remote content is untrusted: the kernel sanitizes the `inputSchema` in a remote description before validation (removes `pattern` / `patternProperties` / `format`; when these constraints appear under `not` / `oneOf` / `if` / `then` / `else`, or the schema uses `unevaluatedProperties` / `unevaluatedItems`, removing them is not necessarily a relaxation and the whole schema is not validated; schemas over 64 KB or nested deeper than 32 levels are not validated; each schema gets its own Ajv instance); the connector also limits response body size and read time itself (openapi: document 2 MB / 30 seconds, response body 5 MB).

## `ToolError`, `kind` and the circuit breaker

- Throw `ToolError(message)`: the message goes to the model **verbatim**, must be English and actionable (contain one of `use` / `call` / `retry` / `check` / `ask` / `pass` / `provide`; the `tool-error-actionable` check of `pnpm check`). When a preview / install fails, the same message (redacted by the injected credentials) is carried into the description of the 502 `connector.connect_failed`, so write it so admins can understand it too.
- `new ToolError(message, { kind: "unavailable" })` means the **remote is unavailable** (cannot connect, HTTP 5xx): it counts toward the connector circuit breaker. The default `kind: "error"` (bad arguments, business errors, still failing after the 401 retry, redirects, 4xx, JSON-RPC business errors) means the remote is reachable, and like an `isError` result it resets the count.
- The circuit breaker lives in the kernel (after `tools.breakerFailures` consecutive failures it opens for `tools.breakerOpenSeconds` seconds); only timeouts, transport / connection errors (exceptions that are not `ToolError`) and `kind: "unavailable"` count. The connector just throws / returns honestly.
- Throwing any other exception: the model sees only `Tool <key> failed (<ErrorName>)…`, and details go into the redacted log. For an upstream HTTP error the model gets only the status code; the body is truncated and logged as a warn.
- A result with `isError: true` means "the call succeeded but the content is an error" (such as MCP's `isError`, or an OpenAPI non-2xx body).

## `listTools`, `connectorData` and routing by the reviewed definition

- When mapping the remote tool list, keep `annotations` (the kernel derives the default policy from them: `readOnlyHint` -> allow, everything else ask); if the description is missing, fall back to title / name and warn. Pass a human title the remote declares as `ToolSpec.title` (e.g. the MCP `title`, else `annotations.title`, trimmed and cut to 80), and optionally `keyArgs` (up to 3 input property names): both are display only, never sent to the model and outside the definition fingerprint, so they never cause drift review; an invalid one is dropped from the snapshot (see "Display metadata" in `.agents/skills/writing-tools`). A connector tool key is `<connectorSlug>__<tool>` and the whole must match `^[a-zA-Z0-9_-]{1,64}$` (see `.agents/skills/writing-tools`); if it is too long / contains illegal characters the kernel neither truncates nor guesses, it disables the tool and writes the reason in `issues`. Tool names come from the connector: normalize remote names to a reasonable length and guarantee uniqueness within one connector (openapi replaces illegal characters in operationId with underscores and cuts to 40 characters; duplicates are reported in the preview).
- **`ToolSpec.connectorData`** (Ruling A21, security): the routing information needed for a call goes in this opaque, JSON-serializable field (OpenAPI: method, path template, parameter locations / styles, request body media type, the resolved server address). The kernel stores it in the snapshot and counts it in `spec_hash` (a change means drift, pending review), and **never sends it to the model**.
- On a call the kernel hands back the tool's **reviewed** definition (`connector_tools.spec`, not the pending `pending_spec`) as the 4th argument of `callTool`, `ctx.spec`. A remote description can be changed (rug-pull), so route by `ctx.spec` and **do not re-read the remote description**; when `ctx` is missing (older kernel) raise an error telling the admin to refresh. A connector like MCP where the remote routes by name may ignore `ctx`.
- What to do when the remote description changes is not the connector's job: the kernel re-runs `listTools` on a schedule (`tools.driftIntervalHours`), on receiving `onToolsChanged`, and when an admin refreshes, and compares with the snapshot; new or changed tools are pending review and unusable until reviewed (see the drift section of `.agents/skills/writing-tools`). So the output of `listTools` should be **deterministic**: the same remote description gives the same spec every time (stable field order, no timestamps / random values), otherwise it triggers review again and again.

## `inspect` and the install preview (Ruling A20)

`inspect({ endpoint, signal })` reads the endpoint's description without credentials and returns `authHints` (the auth methods the remote declares, mapped to the kernel's AppAuth shapes: `bearer` / `basic` / `api_key{in,name}` / `oauth_client{tokenUrl,scopes}` / `oauth_code{authorizationUrl,tokenUrl,scopes}`, with a `scheme` name and an optional `description`; list only the methods the kernel supports) and optional `operations` (`id` is the id used for selection in the endpoint, `method` upper case, `path`, `summary?`). On failure throw an English `ToolError`.

The kernel's `POST /api/v1/orgs/:orgId/connectors/preview` (`connectors.manage`, writes nothing) and the web install wizard work from this: with `inspect` they return `authHints` / `operations`; when `auth: none` is given, or static auth comes with credentials, or the client-credentials flow comes with a client, `listTools` is run and `tools` (key, default policy, `issue`) and `issues` are returned, otherwise `tools: null` (the authorization-code flow is not listed, to avoid dynamic registration). A connector that needs no prefill (such as MCP) does not implement `inspect`, and the kernel null-checks it.

The wizard's first step reads `GET /api/v1/orgs/:orgId/connectors/kinds` (`connectors.manage`): the `kind`s of the loaded `connector@1` implementations whose extension is enabled in the org, each with its `plugin` (the first implementation of a kind, as connector lookup picks it). It offers only those it can build an endpoint for (`mcp`, `openapi`) and, with none, points the org admin to Plugins. Creating and previewing still check only that the kind is loaded on the deployment.

## `onToolsChanged`

When the remote reports that the tool list changed (MCP `notifications/tools/list_changed`), call `args.onToolsChanged?.()`: it returns a promise the connector need not await (catch its rejection), an error only logs a warn, it does not affect the current call, and it may be called multiple times. The kernel uses it to enqueue one drift check for that connector (maintenance queue, deduplicated by jobId `drift-<connectorId>-<minute bucket>`). The connector must not re-fetch the list itself.

Unattended drift checks skip personal-credential connectors because they have no acting account.
Explicit refresh and first connection can list tools with the acting account's credential.
Providers declare `permissions.personalCredentials` with a reviewed purpose for personal use.
The kernel verifies the serving revision, actor and destination before handing off a credential.
Old OAuth links without the audience binding need reconnecting.

## `onElicit`: the remote asks the user for input mid-call

For MCP `elicitation/create` (form and URL modes), call `args.onElicit?.(request)` and return the resulting `ElicitationResponse` to the remote unchanged. **When the kernel did not provide `onElicit`, do not declare the elicitation extension point** (the remote will then not initiate it). URL mode may also appear as the error `-32042` (URL elicitation required): hand them to `onElicit` one by one, and once all are `accept`ed retry the call once.

**The connector must not wait for the user and must not cache answers.** The kernel cannot hold a remote call while waiting for a person (the run pauses, the session closes), so when it needs to ask the user it aborts the `callTool` signal and makes `onElicit` reject with an error; the connector lets that error end this call as is. The kernel turns the request into a generic input request (`packages/kernel/src/tools/elicitation.ts`: a form maps `requestedSchema` to an InputForm subset; URL mode is a form carrying `url` plus a "done" switch), and after the user answers it **re-issues the call with the same input**; when the remote initiates the **same** elicitation again (a form matched by `requestedSchema` + text, a URL by origin + path + text), `onElicit` answers immediately with the answer.

Limitations (Ruling A24, accepted): if the remote does not ask a second time / changes the schema, the answer goes unused (the latter asks again, at most 3 rounds); side effects before the elicitation are performed again with the re-issued call; the URL completion notification (`notifications/elicitation/complete`) is not received, the user's confirmation is authoritative; a form beyond the subset is `decline`d immediately, with an English note appended to the tool result.

## Optional: resources and prompts

- When the session implements `listResources` / `readResource`, the kernel adds two tools `<slug>__list_resources` / `<slug>__read_resource` (both marked `readOnlyHint`, default allow; admins can disable them) and supports `@` references in the web input box (message API `attachments: [{ connectorId, uri }]`; the kernel reads with the sender's credentials, redacts, limits length, and attaches the result as an extra text block of the user message). `listResources` items may carry `size` (bytes). The web picker's second level lists one connector with `GET /orgs/:orgId/connectors/resources?connectorId=` (one session on that connector with the sender's credential; 404 `connector.not_found` for one not active or not in the org, 409 `connector.resources_disabled` when its `read_resource` is off): the kernel does not list MCP app UI templates (`isUiTemplate`: `mimeType` `text/html;profile=mcp-app`, case-insensitive with spaces removed, or a `ui:` URI scheme) or empty resources (`size === 0`; `listableResource`), at most 200. Resource reads (lists and attachments) honor the admin's enable / disable of that connector's `read_resource` tool (Ruling A23: disabled -> not listed, attachment 409 `connector.resources_disabled`).
- When `listPrompts` / `getPrompt` are implemented, the kernel provides `GET /orgs/:orgId/connectors/prompts` and `POST /orgs/:orgId/connectors/:connectorId/prompts/:name`, and the web input box gets `/<connector>:<prompt name>` slash commands. When `getPrompt` fails, throw an English `ToolError` without credentials.
- Both kinds are initiated by the user personally with their own credentials and do not go through tool policy. Code is in `packages/kernel/src/tools/connector-content.ts`.

## Connector templates (C30)

A connector template spares the org from endpoint details: a super admin imports a plugin carrying the template into the catalog, an org admin enables that plugin from the catalog with no input (plugin pages spec §5.2): every template on in the org becomes a connector built from the template alone (`PluginInstaller.planConnector` + `ConnectorsService.createDeferredIn`, the endpoint re-checked by `endpointSchema` and the credential rules, default policies recorded with `policy_source 'template'`). One whose auth needs org input (an org credential or an OAuth client) is `needs_config` until an org admin opens its 配置 on the connectors page (the connector's credentials tab: the template's setup guide, the `editableEndpoint` fields, the credential or client); a personal one is ready for members to connect. For the template file format and how to write `editableEndpoint` and `defaultToolPolicies`, see `.agents/skills/writing-plugins`. What this asks of a connector extension:

- Template import and org install both validate against the connector extension **loaded on this replica** and its `Connector.kind` (not loaded -> import rejected with `catalog.invalid_manifest`, unless the connector is the importing plugin's own extension or comes from one of its dependencies, in which case only the static checks run at import / install `catalog.not_deployed`); the paths in `editableEndpoint` must be findable in your `endpointSchema` (`schemaHasPath` in `catalog/schema-path.ts`: walks object fields, records, union / intersection branches, strips wrappers such as optional / default / the input side of pipe, and **does not enter array elements**). So put fields an org may need to change on object paths and keep field names stable: renaming invalidates already published templates.
- No credentials in the endpoint (a template's presets are visible to every org); anything that needs a credential goes through the auth settings.
- When the deployment setting `customConnectors` is `deny`, an org can create connectors only from the catalog (templates), and manual install returns 403 `catalog.custom_disabled`.
- **Created without listing** (plugin pages spec §5.2.1): installs, scope syncs and upgrades create connectors inside their own transaction with `ConnectorsService.createDeferredIn` (actor null: the kernel itself, `created_by` null since migration 0183; a path that needs an account id for an org credential uses the org's first owner, `orgs/org-owner.ts`), which makes no outbound call: the row has no tools and `tools_synced_at` null, an OAuth connector takes no client. A `ready` connector whose credential is not personal owes `connector-tools-list` (queue `cap-connector-tools`, `ConnectorToolsProcessor` under `WorkerModule`, job id `connector-tools-<connectorId>-<created|configured|connected|endpoint_changed|template_updated>[-<accountId>]-<xact>`, `xact` the owing transaction's `pg_current_xact_id()`) in the same transaction; an org admin's save that turns a `needs_config` connector ready owes it with `configured` (a client credentials client; an authorization-code one waits for a member's first connection), a personal static connector's first member credential with `connected` and that `accountId`. The consumer (`listToolsForJob`) lists like `refresh` and stores with the same compare-and-write as the kernel; it skips a gone, disabled or `needs_config` connector and a missing credential (re-checked under the row lock before writing), and an outbound failure is retried by the queue and leaves the connector `ready` without tools (the drift scan lists it later). The first snapshot, whoever writes it (the job, a refresh, the drift scan), applies the template's `defaultToolPolicies` (`ToolDrift.apply`). Agents get no tools from a `needs_config` connector (`ToolRegistry.forAgent` hides it as `mcp__<slug>__*`, batched through `Credentials.orgInputs`; a call of one of its tools gets that reason). A template connector's editable endpoint fields change with `PATCH /orgs/:orgId/connectors/:id { endpoint }` (`connectors.update`; only a connector with a live `platform_template_id`, only the template's current `editableEndpoint` paths, merged onto the stored endpoint by `mergeEditableEndpoint` in `tools/editable-endpoint.ts`, shared with `templateConnectorInput`; re-parsed with the connector's `endpointSchema`; the audit names the changed paths, never values). No outbound call: a ready, non-personal connector owes `connector-tools-list` with trigger `endpoint_changed`; when any field but `headers` changes (the destination may move: `destinationChanged` in `tools/editable-endpoint.ts`), an OAuth connector loses its tokens (org and members) and a client registered (`dcr`) or discovered (`discovery: "mcp"`) at the old url (a manual one then turns the connector `needs_config` until the admin saves it again), and a personal static connector its members' own credentials (they connect again; the first one owes the `connected` listing), in the same transaction; the `connector.updated` audit names them in `credentialsCleared`; a manual client with fixed endpoints and an org static credential stay. A `client: "dcr"` connector created without a client registers it on the first connect (`ConnectorsService.clientForConnect` from `OAuthFlow.start`, under the lock `connector-dcr:<connectorId>`, once across replicas, ruling R16; nothing is stored when the auth or the discovered URL changed meanwhile).

### Connector template setup guides (spec `2026-11-09-setup-guides-v2-design.md` §9.3, §10, §11)

A template's plugin may ship a `connector-template` guide (`setupGuides` entry with `templates`,
one guide for one or more templates,
writing-plugins). The template's plugin (slack) is usually not the connector extension
(connector-mcp); the guide, its checks and its drift belong to the template, not to the protocol.

- **Places**: admin audience (`connectors.manage`) in the connector's 配置 (its credentials tab,
  above the endpoint fields and credential; saving records the guide ack), and on
  `/connectors/<id>` (接入指南 tab: live checks, drift notice and ack); `setup.read` without a
  target links to the 配置 of a connector made from the template, else to `/connectors`; member audience
  (`connectors.use`) on `/account/connections`, the connector row's 如何连接 sheet. Variables:
  `oauthCallbackUrl`, `signInCallbackUrl`, `templateId`, `templateName`, `connectorName`.
- **How a page finds the guide**: org catalog templates (`connectors.templates`, `GET
  …/catalog/:itemId`) carry `guide: { itemId, guideId } | null`; connector views carry `setupGuide`
  and `guideDrift`, resolved through `connectors.platform_template_id` to the template.
- **Drift**: `connectors.guide_ack` (migration 0106) records `{ guideId, version, hash, mode: null }`
  when a connector is created from the template, and `POST
  /api/v1/orgs/:orgId/connectors/:connectorId/guide-ack { hash }` (`connectors.manage`, 409
  `connector.guide_changed`, audited `connector.guide_confirmed`; a `human-only` Platform exclusion)
  confirms the app was updated. Only the admin audience has drift.
- **Checks never get a secret**: a plugin check on a connector gets the connector id, the template
  id, a manual client's **id** and (member checks) the viewing account id; never the client secret
  or a member's token, which stay with the kernel and the connector extension's `auth()`. Kernel
  checks: `capybara:oauth-client` (manual client id and secret stored), `capybara:connector-tools`
  (a tool snapshot exists), `capybara:connector-connected` (member: the viewer holds a credential)
  and `capybara:oauth-token-endpoint` (the probe below). Results are redacted by
  `Credentials.checkMaterial`, which lists the stored values and the forms they are sent in.

## A member's own tool policies (decision 2026-11-09)

Spec `docs/superpowers/specs/2026-11-09-connector-cards-and-member-policies-design.md`. On a
personal-credential connector each member sets their own 允许 / 询问 / 禁止 per tool for their own
connection (`connector_tool_account_policies`, `tools/connector-account-policies.ts`, routes
`GET` / `PUT …/connectors/:connectorId/tool-policies/me`, always the session's account; an
org-credential connector -> 409 `connector.not_personal`; both routes are Platform exclusions, the
write `human-only`). A personal-credential connector's tool call resolves highest first
(`connectorPolicy` in `tools/policy.ts`): the connector or tool is unavailable, the organization ceiling denies it, or its baseline
is `deny`; the member's 禁止 (a floor no agent lifts); the agent's `toolPolicies` setting (`allow`
allowed for connector tools only); the member's 允许 / 询问; the connector baseline
(`connector_tools.default_policy`, from annotations or the connector template). An
org-credential connector's tool keeps the connector baseline with the agent's tightening only: a stored
`allow` changes nothing there (its calls act as the whole org and no member floor exists). An
`agents.update` / `agents.create` that adds an `allow` is confirmed every time, never remembered. "The member" is `ctx.accountId`, the account
whose personal credential the pipeline injects (a sub-agent: its tree's account; a channel run: the
sender's). A fixed organization ask is bound to the policy row revisions and requires a one-time human approval. Role escalation still applies. Tests:
`test/tools/member-policies.test.ts` (levels, locks, defaults, isolation, acting accounts) and the
`tool-policies/me` cases of `test/tools/connectors.http.test.ts`.

**Git push policy** (sandbox git credentials spec §7, `tools/git-push-policy.ts` `decideGitPush`,
read from PG on every push). The org's default is `connectors.git_push_policy` (`allow` / `ask` /
`deny`, default `ask`), set by an org admin with `PUT …/connectors/:connectorId/git-push-policy`
(`GitPushPolicyBody`, only a connector with git hosts) or the Platform operation
`connectors.set-git-push-policy`; the operation and an API token may only tighten it
(`connector.git_push_widen_not_allowed`), only a person in a session loosens it. A member's standing
push decision is their `connector_tool_account_policies` row `git_push:<host>/<owner>/<repo>`
(written by 「一直允许」 on a push ask): `GET …/tool-policies/me` returns them as `gitPush` (with the
org default; null without git hosts), and the `PUT` may only clear one (null). Tests:
`test/git/connector-git.test.ts`, `test/tools/git-push.test.ts`.

## OAuth and credentials: all in the kernel

A connector only needs to follow "call `auth()` before every request, call `onUnauthorized()` once on 401" above; OAuth itself (`packages/kernel/src/tools/oauth/`) is not in the connector:

- **Network rules**: every OAuth round trip (the discovery probe, protected resource and authorization server metadata, DCR, every token request, the setup check's probe) goes through `packages/kernel/src/net` (`oauthFetch` -> `safeFetch` under `oauthNetPolicy`): https only (loopback http only under `tools.oauthAllowInsecureLoopback`), every resolved address public unless `net.allowPrivateHosts` exempts it, the connection pinned to the checked address, `net.httpsProxy` tunnelling, no redirects (a 3xx is a failed location, never followed), 1 MiB answers. A refused address is `OAuthSetupError` `address_refused` (a non-https URL `insecure_url`), with the network rule's English message; `kc-global-fetch` keeps the global `fetch` out of kernel code.

- The Bearer returned by `auth()` is refreshed by the kernel 60 seconds before expiry; `onUnauthorized()` forces a refresh inside the Redis lock `capk:oauth-refresh:<orgId>:<connectorId>:<owner>` (if another replica already refreshed, the new token is used directly, with no concurrent refresh); when the refresh is rejected -> the credential is deleted and the call gets "connection required". A forced refresh is skipped while the stored token is the refused one and was obtained less than 60 s ago (`OAUTH_REFRESH_COOLDOWN_MS`, decided under the lock on the record's `refreshed_at`, set when the kernel itself obtains a token by a refresh or a client-credentials grant, never by a person's connect, so every replica agrees): the call fails with an actionable ToolError (reconnect if it persists) and one warning; expiry-driven renewal is not affected.
- Auth method `oauth_code` (personal; `discovery: "mcp"` uses RFC 9728 -> RFC 8414 discovery, `discovery: "manual"` supplies `authorizationUrl` / `tokenUrl`; `client: "dcr"` registers per RFC 7591 at install, and if the authorization server does not support DCR -> 502 `connector.connect_failed` with `dcr_unsupported`, switch to `client: "manual"` + `credential: { clientId, clientSecret? }`) and `oauth_client` (org, client-credentials flow). Both require `http.publicUrl` to be configured; optional `tokenAuthMethod` (`client_secret_basic` default / `client_secret_post`).
- **Token types**: a token response's `token_type` must be `Bearer` or `user` (Slack's `oauth.v2.user.access`), case-insensitive, or one the auth settings list in `tokenTypes` (on `oauth_code` / `oauth_client`, at most 5, never `DPoP`: the schema refuses it in any case); every accepted token is stored and sent as `Authorization: Bearer`. Any other type (`DPoP`, `mac`, ...) fails with `unsupported_token_type`.
- **Token endpoint errors**: a 400 / 401 with an RFC 6749 `error` code, or an HTTP 200 whose body has `ok: false` (Slack reports every error this way) or an `error` code and no `access_token`, is a refusal with that code (`ok: false` wins over an `access_token` in the same body: nothing is stored). Only a refresh-token request rejected with `invalid_grant` or Slack's `invalid_refresh_token`, `token_revoked` or `token_expired` clears the matching credential. Client-credentials grants never clear tokens on rejection. The codes `invalid_client` and `unauthorized_client` preserve member credentials and report `oauth_client_misconfigured` so an administrator can check the connector's client settings. Other refusal codes (`invalid_scope`, Slack's `invalid_arguments`, ...) keep the credential and report "ask an administrator to check the app". 429, other 4xx, responses without a parsable code and the transient codes in a 200 body (RFC 6749's `temporarily_unavailable` / `server_error`, Slack's `ratelimited`, `service_unavailable`, `internal_error`, `fatal_error`, `request_timeout`) are all treated as temporarily unavailable and the credential is kept.
- **What the flow sends** (`flow.ts`): the authorize URL always carries PKCE S256 (also for a confidential client), `scope` space-joined (template `scopes`, else the scopes from discovery), `resource` when discovery found one (also on the code exchange and refresh); the callback checks RFC 9207 `iss` only when the authorization server sends it and discovery recorded an issuer. Extra authorize parameters come only from `oauth_code` `authorizationParams` (Google's `access_type: "offline"` and `prompt: "consent"`, Slack's `team`): fixed with the connector (template or the custom install API, no web field yet), names `[a-z][a-z0-9_]` up to 40 characters, values 1-200 printable ASCII, at most 10, appended after the kernel's own parameters on every connect and reconnect and never on the code exchange, a refresh or the setup probe; never a secret (plain JSON, shown in the address bar). The schema refuses the names in `OAUTH_RESERVED_AUTHORIZATION_PARAMS` (the kernel's own, `response_mode`, `request`, `request_uri`, `nonce`, `dpop_jkt`, `authorization_details`, client credentials and token-endpoint names) there and in the query of a manual `authorizationUrl` (any other query stays; templates use `authorizationParams`); `flow.ts` checks the list again and skips such an entry from an old or hand-written row. A template update that changes only `authorizationParams` resets no credentials (`catalog/credential-key.ts`): existing connections keep the grant they got until each member reconnects, so a parameter that changes what a grant means (such as `audience`) reaches a member only on their next connect. A member whose access token dies without a refresh token gets the connect card (`connection_required`), not "unavailable".
- **The setup check probe** (`capybara:oauth-token-endpoint`, `packages/kernel/src/setup/oauth-token-probe.ts`): for a manual client the kernel posts one authorization-code exchange with the stored client record (its `tokenEndpoint` and auth method, as the callback would) and the fixed invalid code `capybara-setup-probe`, through `packages/kernel/src/net` (`safeFetch`: no redirects, `net.httpsProxy`, `net.allowPrivateHosts`, loopback http only under `tools.oauthAllowInsecureLoopback`) with the run's signal. It reads the answer only with `parseTokenRefusal` (the one refusal parser, shared with `tokenRequest`): `invalid_grant` / `invalid_code` ok, a refused client or any 401 failing, `redirect_uri_mismatch` / `bad_redirect_uri` failing with the kernel-built callback URL, anything else (a 2xx token included, never stored) unknown; fixed texts only, nothing logged or written.
- An authorization-code connector does not `listTools` at install (after the first member connects via `POST /orgs/:orgId/connectors/:connectorId/connect` -> authorization server -> `GET /api/v1/oauth/callback`, the tool list is refreshed with their token). To rotate the client secret: `PUT .../credentials/org` with `{ clientId, clientSecret }`; on a connector with no client yet (`needs_config`) the same call sets up its first client as a create does (the client credentials token, or the endpoints from discovery or the auth's URLs).

## Redaction is the kernel's job

Before writing events / archives, the kernel redacts connector tool results and errors (`[REDACTED]`) using the **credential values actually injected** for this call, and logs are redacted too. But the connector still must not write credentials into error messages, logs or tool results on its own: **do not echo request headers**, do not put a URL containing credentials into an error, do not `JSON.stringify` the whole request. In tests use fixtures that "echo the credential" (`echoKey`, `intercept`) to confirm nothing leaks.

## Testing

All from `@capybara-hq/testing` (connector extensions use it as a devDependency):

- `startFakeMcpServer({ tools, resources?, prompts?, sessions?, requireBearer?, verifyBearer?, protectedResource?, unauthorizedTimes?, onCall?, intercept?, sseResponses? })`: simulates slowness, errors, 401, echoed credentials (`calls[].headers`), oversized output, redirects; the `tools` array is re-read on every request, so changing it in a test simulates drift; with `sseResponses: true` a handler can call `ctx.notifyToolsChanged()` to send list_changed mid-call; with `sessions: true` (stateful sessions) a handler can call `ctx.elicit(params)` to initiate an elicitation (recorded in `server.elicitations`).
- `startFakeOpenApiServer({ apiKey?, apiKeyIn?, echoKey?, specRedirect?, spec? })`: `/openapi.json` serves the pet CRUD document `defaultFakeOpenApiSpec`, and `/v1/*` implements it (API key check, 404 / 500 / 302, plain text and binary responses); `setSpec` simulates a document update.
- `startFakeOAuthServer({ dcr?, metadata?, accessTokenTtl?, clients?, tokenDelayMs?, dialect?, tokenType? })`: auto-approving authorization endpoint, PKCE check, refresh rotation, client_credentials, DCR switch, `revokeAccessTokens` / `revokeRefreshTokens`, `failTokenRequests(n, status, body)` (e.g. `200` + `{ ok: false, error: "token_revoked" }`); `dialect: "slack"` answers like Slack's `oauth.v2.user.access` (`ok: true`, `token_type: "user"`, every error HTTP 200 `{ ok: false, error }` with `invalid_code` / `invalid_refresh_token` / `invalid_client_id`), `tokenRequests[].error` records the code sent; `oidc: { issuer? }` adds OIDC (RS256 `id_token` on the code exchange with the authorize `nonce`, `aud` / `azp` = client id, `jwks_uri` in the openid discovery document, `GET /jwks`; `jwksUrl`, `queueLogin(claims)`, `issNext(iss)`, `tamperNextIdToken(claims, { foreignKey?, kid? })`; ID tokens are in `issuedSecrets()`), and `refreshTokenOnlyWith: { access_type: "offline" }` issues a refresh token only when the authorize request carried those parameters; use together with `startFakeMcpServer({ verifyBearer: (t) => as.verify(t), protectedResource: { authorizationServers: [as.issuer], advertise: "header" | "well-known" } })`; the kernel needs `tools.oauthAllowInsecureLoopback: true` and `http.publicUrl`.

Kernel tests run on the core fakes: `fake-connector` (kind `fake`, or `mcp` through its deployment config `kind`: an MCP client for `startFakeMcpServer` with auth, one 401 retry, `connectorData` routes, onToolsChanged, onElicit incl. `-32042`, resources, prompts, inspect) and `fake-openapi` (kind `openapi`). Cases: `packages/kernel/test/tools/mcp-e2e.test.ts`, `mcp-interaction-e2e.test.ts`, `connector-preview.test.ts`, `endpoint.test.ts`, `drift.test.ts`, `elicitation.test.ts`, `breaker.test.ts`, `redact.test.ts`, `oauth/`, and the dual-replica `m3-segment1.dual.test.ts` / `m3-segment2.dual.test.ts`. A kernel change that the official connectors depend on (the `callTool` `ctx`, `onElicit`, preview, `auth()` / `onUnauthorized()`) also needs their tests run in capybara-hq/plugins, which use these same helpers from `@capybara-hq/testing`; changing a helper's behaviour changes their tests too.
