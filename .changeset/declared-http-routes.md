---
"@capybara-hq/plugin-sdk": minor
"@capybara-hq/plugin-tools": patch
"@capybara-hq/kernel": minor
"@capybara-hq/capybara": patch
---

Declared HTTP routes (plan task 3.2a). `ctx.http.registerRouter({ "METHOD path": handler })`
replaces `ctx.http.route`: the kernel builds its route table from the reviewed `permissions.http`
declarations and binds handlers to them. A route may now declare `schema` (`params`, `query`,
`body`, validated by the kernel before the handler), `body` (`json` or `raw`), extra request
`headers`, lower-only `limits` and `response` (`unary` or `stream`); handlers get the validated
input as a third argument. Path patterns are checked (escapes, mixed or misplaced parameters and
wildcards, ambiguous patterns, privileged headers are refused).

Behaviour changes callers can see:

- A request handler receives only the default request headers (`accept`, `accept-language`,
  `content-type`, `content-length`, `user-agent`, `if-none-match`, `if-modified-since`) and the
  route's declared ones: no cookie, `authorization` (kernel, embed or other token) or forwarding
  header reaches it any more.
- Response headers pass through an allowlist: `Set-Cookie`, `Access-Control-*` (CORS),
  `Strict-Transport-Security`, `Clear-Site-Data` and other origin-wide or hop-by-hop headers are
  removed; a `Location` outside the plugin's own `/plugins/<name>/` prefix (or absolute) answers
  502 `extension.bad_response`. The kernel adds `Content-Security-Policy: frame-ancestors 'none'`
  and `X-Frame-Options: DENY` (`frame-ancestors 'self'` under `/ui/`) and
  `X-Content-Type-Options: nosniff`.
- HTML responses (and responses without a `content-type`) outside `/ui/` get
  `sandbox allow-forms` in the kernel's CSP (never `allow-same-origin`); `/ui/` pages keep the
  `/plugin-ui` proxy's embed sandbox.
  A relative `Location` is resolved against the request path and must stay in the plugin.
- `req.url` has the fixed origin `https://extension.invalid`, never the client's `Host`.
- A route declared but not bound by the extension answers 501 `extension.route_unbound`.
- A request path with an encoded `/`, `\` or `.` answers 400 `validation_failed`.
- A unary response is limited to 16 MiB (or the route's lower `limits.responseBytes`); routes that
  stream (SSE) must declare `response: "stream"`.
