---
"@capybara-hq/kernel": patch
"@capybara-hq/plugin-sdk": minor
"@capybara-hq/testing": patch
"@capybara-hq/web": patch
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

Because the endpoint now decides where a connector sends requests, writing one widens the org's
egress and is a person's (AGENTS.md "Platform tool"): an API token or the Platform tool can no
longer create a custom connector (403 `connector.destination_widening_not_allowed`; the
`connectors.create` operation is gone, `connectors.preview` hands the person the install wizard
prefilled) or move a connector's endpoint, or a template connector's, to another destination
(headers still change). The connector form, the endpoint card and the plugin review note that a URL
field lets the connector send requests to that address. The warning's host keeps only the
registrable domain and one subdomain label. A `format: "uri"` field inside a union branch no longer
counts as a destination.

