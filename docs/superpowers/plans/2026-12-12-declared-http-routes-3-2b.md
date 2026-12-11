# 3.2b Declared HTTP routes: streaming, upgrades and rate limits — implementation note

Approved 2026-12-12 with additions (marked "Addition" below); this was the approval draft for task 3.2b of [Wave 3.2](2026-12-04-extension-permission-model.md). It builds on
3.2a ([note](2026-12-12-declared-http-routes-3-2a.md), core #1846) and stacks on that branch.
Implementation starts after maintainer approval. Basis: the [permission model spec](../specs/2026-12-04-extension-permission-model-design.md),
"Kernel-owned resources and declared HTTP", and the [isolation capacity spec](../specs/2026-12-04-isolation-capacity-design.md)
§3 (fair queuing) and §6 (credit-framed streams). Refs #1519.

3.2b is the prerequisite of 3.3a, which marks HTTP isolatable. Isolated `public` routes put
unauthenticated traffic on the deployment lane, so their rate limits are a **hard requirement**:
without them 3.3a cannot ship.

## 1. After 3.2a

- **Streaming in-process.** A `response: "stream"` route passes the handler's `ReadableStream` to
  the socket as it is written. There is no deadline but the client's disconnect, the shutdown
  abort and, for embeds, `caller.exp` (by convention only).
- **Isolated bodies.** An isolated route carries one unary frame each way, at most 128 KiB per
  body. `stream` routes are refused on the isolated path.
- **Upgrades.** WebSocket and other upgrades are refused at review: no declaration field allows
  them.
- **Rate limits.** The only limit is `plugin-public-write`: 300 per minute per client IP per
  extension, on `public` POST, PUT and DELETE. It fails open when Redis is down. GETs and
  authenticated routes are unlimited.

## 2. Declarations (SDK)

`permissions.http` entries gain the following fields. All of them are part of the review hash,
and every limit may only be lowered below the kernel's configured ceiling (§5).

```ts
response?: "unary" | "stream" | "websocket";   // "websocket": an upgrade route, GET only
limits?: {
  requestBytes?: number;      // 3.2a
  responseBytes?: number;     // 3.2a, unary
  perMinute?: number;         // requests (or upgrades) per rate identity per route
  concurrent?: number;        // open streams or sockets per rate identity per route
  streamSeconds?: number;     // a stream or socket's longest life
  messageBytes?: number;      // websocket: largest message either way
  messagesPerSecond?: number; // websocket: messages from the client per socket
};
```

The SDK handler of a `websocket` route takes a kernel-owned socket instead of returning a
`Response`:

```ts
type SocketHandler = (socket: RouteSocket, caller: RouteCaller, input: RouteInput) => Promise<void>;
interface RouteSocket {
  /** Messages from the client, in order; ends when the socket closes. Backpressure: one at a time. */
  messages: AsyncIterable<string | Uint8Array>;
  /** Resolves once the kernel accepted the message for the client (credit). */
  send(data: string | Uint8Array): Promise<void>;
  close(code?: number, reason?: string): void;
  /** Aborts on client close, deadline, revocation or shutdown. */
  signal: AbortSignal;
}
```

`registerRouter` checks that a `websocket` route is bound with a `SocketHandler`; the same rows,
access and validation of 3.2a apply. Review and admission refuse:
- `websocket` on any method but GET;
- a limit above its ceiling;
- an upgrade protocol other than WebSocket.

## 3. Kernel-owned streams and sockets

The kernel holds the client connection in both tiers. A handler never touches the socket.

| | Streamed response (`stream`) | WebSocket (`websocket`) |
| --- | --- | --- |
| Credit | The kernel pulls the handler's next chunk only after the previous one was written to the socket without backpressure (`drain`). | Each `send` resolves after the frame is queued under the socket's buffered-amount ceiling. `messages` yields the next client message only after the handler took the previous one; a client sending faster than that is paused (TCP backpressure), then closed at `messagesPerSecond`. |
| Cancellation | Client disconnect, route withdrawal, revocation and shutdown abort the handler's `req.signal`, cancel the body and close the socket. | The same, through `socket.signal`; the kernel closes the socket with 1001 or 1008. |
| Deadline | `streamSeconds` (default from config, §5); an embed caller's `exp` is enforced by the kernel, not by convention. At the deadline the stream ends and the handler is aborted. | The same; idle sockets are pinged by the kernel and closed after two missed pongs. |
| Limits | Each chunk ≤ 64 KiB (split above); no total size; the response policy of 3.2a applies to the headers. | Messages ≤ `messageBytes` (default 64 KiB), text or binary; 1009 above it. |

- **Upgrades** go through `@fastify/websocket` in the plugin scope, already used by dial-in and the
  device viewer. The access check, rate limit and concurrency slot are taken in `onRequest`,
  before the upgrade completes; a refusal is a plain HTTP answer.
- **Roles.** Plugin routes stay on the `api` role. A long connection is released on shutdown by
  the same abort as today's SSE.

## 4. The isolated path

One lease per request, with a handle per body or socket. The child's pull and write calls are
the credit, matching the existing `net` and `storage` byte streams (`child-streams.ts`: one
outstanding read per handle, chunks ≤ `ISOLATED_STREAM_CHUNK`, 64 KiB).

| Flow | Mechanism |
| --- | --- |
| Request body > 128 KiB | The frame carries a body handle instead of base64. The child's `Request.body` pulls `http.read(handle)` chunks from the kernel, up to `requestBytes` (1 MiB ceiling, already read and validated by the kernel). |
| Response body > 128 KiB, or `stream` | The child writes `http.write(handle, chunk)` (binary RPC chunk). Each write resolves after the kernel accepted it, which is the credit. Unary: the kernel buffers up to `responseBytes` and then applies the policy. Stream: the kernel passes the chunks to the socket. |
| WebSocket | `socket.send` is `http.ws.send(handle, message)`; `messages` pulls `http.ws.receive(handle)`; `close` is `http.ws.close`. The kernel side holds the real socket and applies the limits of §3. |

- **Lifetime (Addition: a generic RPC capability).** A stream or socket outlives the 60 s unary
  RPC ceiling, so the invocation becomes a **stream lease**. 3.2e and 4.2a have not started, so
  3.2b lands it, as a general capability of `IsolatedRpcPeer`, not an HTTP one; 3.2e (`web-fetch@1`)
  and 4.2a reuse it unchanged.
  - A call may ask for a lease instead of a unary deadline. Its first term is at most the unary
    ceiling, and its hard limit is set by the kernel side.
  - **Renewal:** the kernel renews the term while the lease's owner (the stream or socket) is
    alive; a child cannot extend it.
  - **Deadline:** the kernel enforces the hard limit (`streamSeconds` here) whatever the child does.
  - **Revocation and cancellation:** revocation, the invocation's abort and the peer's close end
    the lease at once on both peers.
  - Unary calls keep the 60 s ceiling, and a lease can only be granted by the kernel side.

  This part is reviewed on its own focus.
- **Fencing.** Handles are scoped to the invocation, so revocation, withdrawal and the
  invocation's end close them; a late `http.write` is refused.
- **Lane slots.** Each open stream or socket counts in its lane's stream slots, so the existing
  per-lane and fair-queue caps bound concurrent streams.

## 5. Rate limits and concurrency

**Rate identity**, from the verified caller only, never from a header or the body:

| Caller | Identity |
| --- | --- |
| `member`, `admin` | the account |
| `embed` with an account | the account bound to the token |
| `embed` without an account (share pages), `public` | the kernel's verified client IP |

**Addition (client IP).** The client IP is only the address the kernel's trusted-proxy
configuration resolves: Fastify's `request.ip` under `http.trustProxy`, the same one the existing
throttlers use. `X-Forwarded-For` is never read directly, so a forged header from an untrusted hop
cannot buy a new quota; a test sends rotating forged values and stays limited.

**Keys:** `plugin, canonical route (METHOD + declared path), identity`.

- **Requests:** a fixed one-minute window in Redis (the throttler storage), counted for every
  method, GET included.
- **Upgrades:** each counts once against `perMinute` when it is made.
- **Concurrency:** open streams and sockets per key are counted per replica, and slots are
  released when the connection ends. Across replicas the per-identity cap is at most
  `replicas × concurrent`, the same replica-local accounting as lanes.
- **Addition:** the effective cross-replica cap is **replicas × `concurrent`**, and the docs say
  so. When the hot config lowers a limit, open connections are not cut; new ones count against
  the new value.

**Ceilings and defaults** come from the kernel config. Proposed: a platform-only, hot
`extensionHost.routes` object, following adding-config. It touches `config/schema.ts`, shared
with 3.1c, so I'll coordinate with c0badefd before changing it.

| Field | Default | Meaning |
| --- | --- | --- |
| `publicPerMinute` | 300 | `public` (and accountless embed) requests per IP per route |
| `accountPerMinute` | 600 | authenticated requests per account per route |
| `publicConcurrent` / `accountConcurrent` | 4 / 16 | open streams or sockets per identity per route, per replica |
| `publicStreamSeconds` / `accountStreamSeconds` | 900 / 3,600 | longest stream or socket life |
| `messageBytes` / `messagesPerSecond` | 64 KiB / 50 | WebSocket limits |

- **Manifest limits** apply below these ceilings only; review and admission refuse a higher one.
- **Refusals:**
  - 429 `rate_limited` with `retry-after`;
  - 429 `rate_limited` "too many open streams" for concurrency;
  - both counted in `capybara_isolation_rejections_total` for isolated routes, or a new
    `capybara_extension_route_rejections_total{plugin, route, reason}` for all routes.
- **The old `plugin-public-write` throttler is removed:** the route limits replace it (per route,
  not per extension, and GETs included).

**Redis down.** In-process routes keep today's fail-open behaviour. A route on the **isolated
path** with `public` access (or an accountless embed) **fails closed** with 503: the lane must
never see unauthenticated traffic it cannot bound. Authenticated isolated routes fail open, since
their identities are already admitted by the lane's fair queue.

## 6. Multi-replica and AGENTS.md rules

- **Shared state:** request counts live in Redis with the window as TTL. Concurrency counts are
  replica-local accounting of a replica's own connections, released on close and shutdown,
  bounded and idempotent.
- **Timers:** none beyond the stream deadline, which is cleared when the stream ends, and the
  WebSocket ping. Both are per-connection and end with it.
- **Shutdown:** a draining replica refuses new upgrades with 503, then aborts open streams and
  sockets within the existing drain budget (1001 for sockets).

## 7. Tests

- **Unit:**
  - the declaration checks (websocket only on GET, ceilings);
  - the rate key derivation for each caller kind, never from the body or headers;
  - the window counting and the concurrency slots (acquire, release, double release);
  - the WebSocket message limits.
- **Integration (in-process):**
  - **SSE backpressure:** a slow client holds the handler's pull;
  - **deadlines:** `streamSeconds` and an embed's `exp` end the stream; the handler sees the abort;
  - **WebSocket:** echo through the kernel socket, `messageBytes` 1009, `messagesPerSecond` close,
    idle ping and pong, revocation and withdrawal close with 1008, shutdown with 1001;
  - **rate limits:** per route and per identity, public by IP and authenticated by account,
    `retry-after`, a lower manifest limit, a higher one refused at load; concurrency slot release
    after close;
  - **Redis outage:** isolated public fails closed, in-process stays open.
- **Isolated (container, test seam):**
  - a 1 MiB request body through the credit stream;
  - a 4 MiB unary response and an SSE stream through `http.write`, with backpressure;
  - a WebSocket echo;
  - a stream lease past 60 s;
  - revocation mid-stream.
- **Dual-replica:** limits are counted across replicas for the same identity, and concurrency is
  per replica.

## 8. Files

- **New:**
  - `extensions/routes/streams.ts` (credit, deadlines, cancellation, both tiers);
  - `routes/rate-limits.ts` (identity, windows, slots);
  - `routes/sockets.ts` (WebSocket ownership);
  - `isolated/codecs/http.ts` handles (`http.read`, `http.write`, `http.ws.*`).
- **Order (Addition):** 3.2b stacks on 3.2a. Review fixes to #1846 come first and 3.2b rebases
  after them. `config/schema.ts` changes after 3.1c's #1840 merges: rebase, then regenerate
  `docs/config.md`. The plugins side (example-board's SSE and anything a lower limit affects)
  goes in plugins #500 or a follow-up there.
- **Changed:**
  - `http/plugin-dispatch.ts` (upgrade path, slots);
  - `routes/auth.ts` (the public-write throttler removed);
  - `infra/throttler/named-throttlers.ts`;
  - `isolated/rpc.ts` and `child.ts` (the stream lease, unless 3.2e or 4.2a landed it);
  - `child-registration.ts`;
  - the SDK (`http-access.ts`, `ctx.ts`), the SDK API report, `config/schema.ts` (after
    coordinating with 3.1c), `docs/config.md`;
  - writing-extensions.
- **Changesets:** the SDK, kernel and images, with the behaviour changes:
  - public GETs now limited;
  - per-route limits replace per-extension ones;
  - stream deadlines enforced.

Risk: high, a trust boundary. The PR is reviewed alone.

## Decisions to approve

1. A `websocket` response mode with a kernel-owned `RouteSocket`; upgrades go through the plugin
   scope's `@fastify/websocket`, on the `api` role.
2. Rate identity from the verified caller only (account, else the verified client IP). Keys are
   `plugin + route + identity`, every method counts, and the old per-extension public-write
   throttler is removed.
3. The defaults of the `extensionHost.routes` table (§5); manifest limits only lower them.
4. Isolated `public` (and accountless embed) routes fail closed when Redis is down; everything else
   keeps failing open.
5. 3.2b lands the stream lease past 60 s, unless 3.2e or 4.2a has landed it first.
6. Concurrency caps are per replica (no cross-replica coordination), bounded by
   `replicas × concurrent`.
