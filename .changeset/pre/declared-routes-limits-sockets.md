---
"@capybara-hq/plugin-sdk": minor
"@capybara-hq/kernel": minor
"@capybara-hq/capybara": patch
---

Declared route rate limits, stream deadlines and WebSocket routes (plan task 3.2b, part 1).

- A route may declare `response: "websocket"` (GET only) and bind `{ websocket: handler }` with
  `ctx.http.registerRouter`; the handler gets a kernel-owned `RouteSocket` (`send`, `close`,
  `onMessage`, `onClose`, `signal`). The kernel enforces `limits.messageBytes` (close 1009) and
  `limits.messagesPerSecond` (1008) both ways, pings the client, and closes with 1001 at the
  socket's longest life or shutdown and 1008 when its route is no longer served.
- New lower-only `limits`: `perMinute`, `concurrent`, `streamSeconds`, `messageBytes`,
  `messagesPerSecond`, capped by the platform's new hot `extensionHost.routes` ceilings (a
  higher declared value is logged at load and the ceiling applies).

Behaviour changes callers can see:

- Every extension route request is rate limited per route and caller (the account, else the
  client IP the kernel's `http.trustProxy` resolves): GETs and authenticated routes included,
  300 / 600 a minute by default, 429 `rate_limited` with `retry-after`. The old per-extension
  limit on public writes is gone.
- Open streams and sockets are limited per route and caller on each replica (4 public, 16 with an
  account), and a stream ends at its longest life (15 minutes public, 1 hour with an account) or
  an embed token's expiry.
- An isolated route reached without an account answers 503 while the rate limit storage is down.
- The WebSocket upgrade listener is shared by extension routes and the gateway's device routes; a
  device frame over `devices.dialIn.maxFrameBytes` still closes with 1009.
