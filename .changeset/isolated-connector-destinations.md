---
"@capybara-hq/kernel": patch
"@capybara-hq/plugin-sdk": minor
"@capybara-hq/testing": patch
---

Isolated connector egress is destination-bound (#1519). A connector session's calls (and an
`inspect`) may reach the exact origins of the endpoint's URL fields, the credential-origin fields
and the other `format: "uri"` fields, computed by the kernel from the endpoint it opened the
session with. Before, connector-mcp and connector-openapi declare no network host, so every request
of an isolated connector session was refused, silently. Every other destination stays refused: the
broker now logs one warning per invocation (plugin, org and host only), and the call fails with an
actionable ToolError naming the host and the endpoint field to set (an OpenAPI call to a document's
`servers` asks to set `baseUrl`). `ctx.net`'s rules are unchanged: a private or metadata address in
an endpoint is still refused, now reported with `ctx.net`'s reason.

- `@capybara-hq/plugin-sdk`: `connectorEndpointOrigins(schema, endpoint)`, the origins of every URL
  field of a connector endpoint.
- `@capybara-hq/testing`: the `fake-connector` fixture's `fake_fetch` tool sends one GET to any URL.
