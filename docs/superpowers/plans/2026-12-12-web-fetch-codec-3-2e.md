# 3.2e: the `web-fetch@1` codec

Implementation note for plan task 3.2e of
[the extension permission model plan](2026-12-04-extension-permission-model.md). Refs #1519.
The plan row: a stream lease bounded by the WebFetch deadline, beyond the 60 s unary ceiling, and
broker checks per request and redirect. The generic RPC lease already landed in 3.2b (#1852:
`IsolatedRpcPeer` `lease: "grant" | "accept"`, `RpcCallOptions.lease.hardMs`, kernel renewal, the
hard limit enforced by the kernel) together with leased lane invocations (#1859:
`Invocation.lease`, a stream slot). 3.2e is the first **codec** to use it.

## 1. Where we are

- **The point:** `web-fetch@1` (`plugin-sdk/src/web.ts`) has `configured?(config)` and
  `fetch({ url, config, orgId, signal }) → WebFetchPage { finalUrl, title?, markdown, contentType? }`.
  The official provider is jina, which calls Jina's reader through `configUrlFetch(ctx.net, …)`.
- **The kernel side:** `tools/builtins/web/fetch.ts` resolves the org's provider, calls `fetch` and
  caches the page cut to `web.fetch.maxPageChars` (default 400,000 characters). It then checks
  `finalUrl` without DNS: another site returns a `redirect`, and a URL WebFetch may not fetch is an
  error.
  - One WebFetch call has `web.fetch.timeoutMs` (default 180 s) for the fetch and the answering
    model call together.
- **Isolation:** `web-fetch@1` is not isolatable yet. It is marked in 3.3a, after plugin evidence.
  There is no codec.
- **Two gaps an isolated provider would hit today:**
  1. A codec call is a unary RPC bounded by `CODEC_RPC_CEILING_MS` (60 s). `lanes.invoke` leases
     only non-codec invocations (`leased = scope.lease !== undefined && !codec`), so a slow page
     fails at 60 s.
  2. A page of 400,000 characters is up to about 1.2 MB of UTF-8. That is far over the 256 KiB RPC
     frame, so it cannot come back as one reply.

## 2. What 3.2e changes

### 2.1 The codec (`isolated/codecs/web-fetch.ts`)

- **`configured`**: unary, 2 s, like `web-search`, with `config` only. The point's `configured`
  takes no credential presence.
- **`fetch`: a leased codec method.**
  - The request is `{ url, orgId, config, maxChars }`. `url` is already normalized by the kernel
    (`normalizeFetchUrl`), and `maxChars` is `web.fetch.maxPageChars`.
  - It runs on the org lane of `orgId`, in a **stream slot** (`work: "stream"`).
  - Its deadline is the WebFetch call's own deadline (`ctx.signal` and the remaining
    `web.fetch.timeoutMs`), never more than `web.fetch.timeoutMs`.
- **The reply is the page without its markdown:** `{ finalUrl, title?, contentType?, chars }`. The
  markdown arrives before the reply, in chunks (2.3). Errors are the `WebProviderError` kinds, as for
  `web-search`; anything else is `unavailable`.
- **Kernel checks are unchanged and stay authoritative:**
  - `normalizeFetchUrl` on `finalUrl`, the same-site redirect rule, the empty-page error and
    `capMarkdown`;
  - the child's reply is schema-checked (lengths, a `finalUrl` within the URL limit, `chars` equal
    to what arrived).

### 2.2 Leased codec methods (generic, in `codecs/index.ts` and `lanes.ts`)

- **Opt-in per method:** a codec method may declare `lease: true` with a `maxTimeoutMs` above
  `CODEC_RPC_CEILING_MS`. For `web-fetch.fetch` that bound is the codec's own ceiling, 10 minutes
  (`web.fetch.timeoutMs` has no schema maximum), and the WebFetch call's deadline caps it further.
  Unary methods keep the 60 s ceiling: the registry refuses a unary method above it, and a unary
  codec call with a deadline above 60 s is still refused, as today.
- **`lanes.invoke` leases a codec invocation when its method is leased:**
  - The RPC call gets `lease: { hardMs }`, with `hardMs` the codec deadline remaining.
  - Each term is at most the unary ceiling and is renewed by the kernel.
  - The codec's `laneReady()` and `remainingMs()` semantics stay. The method limit starts when the
    lane is ready, so a cold start does not eat the fetch's time.
- **The signal:** the codec invocation's signal, as today. It links the grant, the authority, the
  lane lifetime and the caller's abort, which is the precondition #1852 L1 states for any lease.
  The lease never outlives the WebFetch deadline, because the codec deadline is capped by it.

### 2.3 Chunked results (generic: `codecs/index.ts`, broker)

- **A codec invocation may carry a result sink:** a bounded byte buffer on the invocation. It has
  one broker method, `codec.write(bytes)`, chunks of at most 64 KiB, one at a time.
  - The sink is capped by the request; for `web-fetch` the cap is `maxChars × 4` bytes. A write
    over the cap, after the reply, or outside the invocation is refused (`refused`).
  - The kernel decodes the bytes as UTF-8 once the reply arrives, and requires
    `chars === decoded.length`.
- **The same fence as `HttpExchange`:** the sink lives on the invocation, so its end, abort or
  revocation refuses every later write. A sink write is a short callback (it never waits for
  credit), so it takes the normal serving callback allowance.
- **Why not reuse `http.write`:** HTTP writes are consumer-credited streams to a socket. A codec
  result is a bounded value the kernel needs whole before it checks `finalUrl` and caches the page.
  A plain bounded sink is simpler and enough. 4.2a's model streams can use the same sink, or its
  own delta frames, when that lands.

### 2.4 Broker checks per request and redirect

- **Every request is its own brokered request.** An isolated provider reaches the network only
  through `ctx.net.fetch` (`net.fetch` in the broker), and the broker **never follows redirects**:
  `redirect: "manual"` returns the 3xx, and anything else turns a 3xx into `net.redirect`. A
  provider that follows a redirect therefore makes a new `net.fetch` for each hop. Each hop gets
  the same checks as the first request:
  - the org's network policy and the reviewed `permissions.network` hosts;
  - DNS with the private, loopback, link-local and metadata ranges closed;
  - the pinned connect address, and the grant's currency.
- **3.2e adds a hop bound per invocation:** at most 10 `net.fetch` calls per `web-fetch.fetch`
  invocation, counted on the invocation. More are refused (`refused`, which the provider sees as
  a failed fetch). This stops a redirect loop or a fan-out from turning one WebFetch into
  unbounded egress.
- **`finalUrl` is still checked by the kernel** after the reply (2.1), whatever the provider claims.

### 2.5 The child side and the test seam

- **The child registers `web-fetch@1` like `web-search@1`** (`child-registration.ts`): a
  `web-fetch` descriptor, `web-fetch.configured` and `web-fetch.fetch` handlers.
  - The child cuts the markdown to `maxChars` and writes it in chunks through `codec.write`.
  - It then answers with the page without its markdown.
- **The seam:** the point stays unmarked until 3.3a. Tests reach it through the isolation test
  seam with a new admission flag, `webFetchFixture`, like `httpRoutesFixture`, and a fixture
  extension `isolation-web-fetch` in `@capybara-hq/testing`.

## 3. What does not change

- The `web-fetch@1` SDK contract (no SDK API change) and the official jina provider. Jina already
  uses `ctx.net` through `configUrlFetch`, so it fits the isolated broker as is; its evidence is
  P3.2's.
- The WebFetch tool's behaviour, its cache and its errors.
- The isolated HTTP routes of 3.2b. The codec lease uses the same lane machinery, but leased codec
  calls are a codec method's opt-in, not a route's.

## 4. Multi-replica and AGENTS.md rules touched

- No new shared state. The sink and the hop count live on the invocation and end with it. The
  lease is per invocation, renewed by the replica that holds it.
- **Extensions:** "only declared surfaces; an org call carries its effective config" holds. The
  codec passes `config` per call, like `web-search`.
- **Sandboxes and network:** "the network is one kernel setting under org and platform ceilings;
  private ranges, metadata and host services stay closed" holds per hop (2.4). No AGENTS.md line
  changes.

## 5. Tests

- **Unit:**
  - the codec frames: the request schema, the reply schema, `chars` mismatch refused, error kinds;
  - the sink: chunk bound, cap, one write at a time, writes after the reply and after abort
    refused;
  - leased codec methods: `lanes.invoke` leases a `lease: true` method past 60 s in unary terms
    (fake clock) and ends it at the codec deadline; a unary codec method with a deadline above
    60 s is still refused;
  - the hop bound: the eleventh `net.fetch` of one invocation is refused.
- **Integration (in-process kernel, isolated lanes with the RPC fixtures):** a slow provider
  (65 s on a fake clock) answers through the lease; a 1 MB page arrives in chunks and is cut to
  `maxPageChars`; a `finalUrl` on another site becomes a `redirect`; revocation mid-fetch ends it
  at once.
- **Container (isolation profile, test seam `webFetchFixture`):** the `isolation-web-fetch`
  fixture fetches a page from a fake server through `ctx.net`:
  - it follows a manual redirect on the same site, which succeeds;
  - a redirect to a private address is refused by the broker on that hop;
  - a 300 KB page arrives whole through the sink.

## 6. Delivery

One core PR, reviewed alone (trust boundary, high risk):

- `codecs/web-fetch.ts`, `codecs/index.ts` (leased methods, the sink), `lanes.ts` (codec leases),
  `broker.ts` (`codec.write`, the hop bound), `revision.ts`, `child-registration.ts`;
- the test seam flag and the `isolation-web-fetch` fixture;
- the writing-extensions skill (isolated web fetch) and a kernel changeset.

There is no SDK change, so no plugin train. Marking the point isolatable stays with 3.3a.

## Decisions to approve

1. Leased codec methods as a generic opt-in (`lease: true` per method), first used by
   `web-fetch.fetch`, in a stream slot, with the deadline from the WebFetch call.
2. A generic bounded **result sink** (`codec.write`) for codec results larger than a frame,
   instead of credit-streamed writes.
3. Redirects stay manual: each hop is its own brokered `net.fetch`, plus a bound of 10 `net.fetch`
   calls per fetch invocation.
4. A new test seam flag, `webFetchFixture`, until 3.3a marks the point. No SDK change.

## Approval (coordinator, 2026-12-12)

All four decisions approved, with these additions:

1. **Two timed phases.** Before `laneReady` a leased codec call still runs under the lane start
   budget (#1839, 10 s); after it, the hard limit is what remains of the WebFetch call's own
   deadline. Time the lane start did not use is never handed to the provider, and the whole call
   never exceeds the caller's deadline.
2. **Sink memory.**
   - Each in-flight fetch holds at most `maxChars × 4` bytes (about 1.6 MB at the default 400,000
     characters).
   - The total is bounded by the stream slots; the note states the per-replica maximum at the
     largest configuration.
   - When `web.fetch.maxPageChars` is raised, the sink cap follows, but under an absolute hard cap
     (8 MB) that never grows.
3. **The hop bound's error is actionable**, and the refusal is logged with closed fields only
   (plugin, org, hops), never the URL.
4. One core PR, reviewed alone by 8634d152.

## As built

- **The two phases** (approval 1): the codec invocation starts with the lane start budget
  (`LANE_COLD_START_BUDGET_MS`, 10 s) as its deadline. At `laneReady()` the deadline becomes the
  ready time plus the method limit (10 minutes), capped by the parent deadline: the WebFetch call's
  `toolCallDeadlines` entry and the call's own facts. `lanes.invoke` then sets the RPC call's hard
  limit to what remains of that deadline (`leaseRemainingMs`), in unary terms the kernel renews.
  Time the lane start did not use is not added; the lease's `hardMs` (10 s + 10 minutes, at most
  `MAX_RPC_LEASE_MS`) is only the outer cap. Tests: `isolated-lanes.test.ts` (the lease's hard
  limit after a 250 ms cold start is the caller's 300 s minus 250 ms; red without the `lanes.ts`
  change), `isolated-revision.test.ts` (10 s before the lane, the caller's deadline after).
- **The page limit and the sink** (approval 2):
  - The kernel asks for `min(web.fetch.maxPageChars, 2,097,152)` characters, read per call
    (hot). The sink is four bytes a character: 1.6 MB at the default 400,000 characters. Raising
    `maxPageChars` raises it up to the absolute cap `CODEC_SINK_MAX_BYTES`, 8 MiB, which no
    setting changes. A longer page is cut to 2,097,152 characters in isolation; the WebFetch tool
    cuts it to `maxPageChars` anyway.
  - Each in-flight fetch holds one stream slot of a standard lane, so one replica holds at most
    `servingLanes × standardStreamsPerLane` sinks per provider extension. With the `standard`
    preset that is 8 × 16 = 128 fetches: about 205 MB at the default page limit, 1 GiB at the
    8 MiB cap. At the schema maximum (64 lanes × 256 streams) the theoretical bound is 128 GiB,
    so an operator who raises both settings sizes the replica for it. A sink only holds what the
    provider wrote, and it is dropped when the invocation ends.
  - **Replica budget (#1862 review L1):** all sinks of a replica reserve their bytes in one
    `CodecSinkBudget` of 256 MiB, held by the extension host, released when each invocation ends
    (after the kernel decoded the page). Past it `codec.write` answers `overloaded` (a warning
    with plugin and org, once per sink) and the fetch fails as `unavailable`, whatever the child
    answers. So the bound above is 256 MiB per replica whatever the presets and page limit, about
    three times that at peak while pages are joined and decoded.
- **The hop bound** (approval 3): the broker counts every `net.fetch` of the invocation before any
  other check. The eleventh is refused and logged as a warning, "isolated codec call exceeded its
  network request bound", with `plugin`, `orgId` and `hops` only. The adapter then reports the
  fetch as a `ToolError`: "The page needed more than 10 network requests (redirects included);
  fetch the final URL directly or use another source."
- **Config.** `web-fetch.configured` gets the public projection and credential presence, like
  `web-search.configured`. `web-fetch.fetch` gets the org's effective config the way a tool does,
  through the invocation's config version, not in its arguments. Credential placements cover only
  `directory.listMembers` and `web-search.search` in the SDK, and 3.2e makes no SDK change. A
  placement for `web-fetch.fetch` (so jina's key stays with the kernel) belongs with the plugin
  evidence of 3.3a, as an SDK change of its own.
- **Seam and fixture.** `webFetchFixture` makes `web-fetch@1` isolatable for the named plugin in
  tests only (`tokens.ts`, `admission.ts`, `isolation-test-seam.ts`, the testing package's
  admission flags). The `isolation-web-fetch` fixture follows redirects by hand through `ctx.net`.
  The container test covers a same-site redirect, a 300 KB page through the sink, a redirect loop
  stopped at 10 requests with the actionable error, and a hop to `169.254.169.254` refused by the
  broker.
