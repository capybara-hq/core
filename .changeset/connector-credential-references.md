---
"@capybara-hq/plugin-sdk": minor
"@capybara-hq/kernel": minor
"@capybara-hq/testing": minor
---

Connector credentials become one-use kernel references: connector code never holds a token or key.

- SDK: `ConnectorOpenArgs.auth()` returns a `ConnectorCredential` (`{ secretRef? }`) to pass to `ctx.net.fetch(url, init, { orgId, secretRef })`; `AuthInjection` is gone from the SDK. `onToolsChanged` returns a promise. `credentialOrigin()` marks the endpoint fields whose origin may receive credentials; `connectorEndpointJsonSchema`, `credentialOrigins` and `credentialOriginFields` read the mark.
- Kernel: every connector session's `auth()` (tool calls, tool listings and drift checks, prompts and resources) issues references bound to the connector's plugin, the org, the operation and the exact origins of the marked endpoint fields, claimable once until the operation's deadline (at most 60 s). `ctx.net` claims them for in-process connectors and the isolated broker for isolated ones: an org is required, the origin must match exactly, the plugin's own authorization, cookie and forwarding headers are refused, https is required unless the org allows the http origin (or loopback under `net.allowInsecureLoopback`, in process), redirects are refused and a reflected credential is removed from the response. A connection with credentials whose endpoint sets no credential origin gets an error naming the field to set. The reflected-credential filter of credentialed responses now holds back only a tail that may start a credential, so a streamed response (server-sent events awaiting an answer) is no longer stalled.
- Testing: `fake-connector` and `fake-openapi` pass the reference and mark `url` / `baseUrl` as their credential origin; `startFakeMcpServer` records each request's `url` (path and query).
