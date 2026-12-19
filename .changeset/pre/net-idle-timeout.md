---
"@capybara-hq/plugin-sdk": patch
"@capybara-hq/kernel": patch
---

`ctx.net.fetch` takes `opts.idleTimeoutMs`, the response body's idle bound for that request
(undici's per-request `bodyTimeout`; default `NET_IDLE_TIMEOUT_DEFAULT_MS`, 300 s, now stated).
A long-lived stream states its own bound, or 0 for none, which is accepted only with an
`init.signal`: without one the request is refused before any I/O, in process and through the
isolated broker alike. A model provider's fetch inside its stream inherits the model's idle
watchdog (`streamIdleTimeoutMs`, else `runtime.streamIdleMs`) plus 5 s, so a long silent stream
ends with the watchdog's `timeout`, not a transport error at 300 s.
