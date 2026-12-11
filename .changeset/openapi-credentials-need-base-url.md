---
"@capybara-hq/kernel": patch
"@capybara-hq/capybara": patch
---

An OpenAPI connection with credentials must set its API base URL (`baseUrl`): since connector
credentials became kernel references, the credential is sent only to the `baseUrl` origin, never to
the document URL or the document's `servers`. An existing OpenAPI connection with credentials and no
`baseUrl` now fails with an error asking to set `baseUrl`; set it in the connection's endpoint. MCP
connections are unaffected (their `url` is the credential origin).
