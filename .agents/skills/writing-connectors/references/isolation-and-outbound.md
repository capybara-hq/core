# writing-connectors: Isolated tier and outbound request rules

Part of [SKILL.md](../SKILL.md).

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
