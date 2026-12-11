---
"@capybara-hq/plugin-sdk": patch
---

`ExtensionNet` gains optional `websocket(url, opts?)` and `upgrade(url, init)` (`ctx.net`): a
WebSocket (`ExtensionWebSocket`, a WHATWG-shaped object with an async iterator of messages, for
client libraries that take a WebSocket class or factory) and an HTTP/1.1 upgrade with a byte duplex
(`ExtensionDuplex`) on 101, under the same destination rules as `fetch`. With `redirect:
"follow"` the handshake follows same-origin redirects only (at most 3); a cross-origin redirect is
refused. `ExtensionWebSocket.send` throws once more than 1 MiB is unsent (Capybara's backpressure,
not the WHATWG semantics): await `drain()`. Both methods are optional so the SDK still types kernels
that predate them. `NetDeniedCode` adds `egress.upgrade_limit` (a concurrency cap on upgraded
connections) and `egress.upgrade_isolated_unsupported` (isolated extensions cannot open them yet).
