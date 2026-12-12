# 3.1c Brokered egress upgrades: implementation note

Tracking: capybara-hq/core#1519, plan row 3.1c (Wave 3.1). Spec: extension permission model design
§ "Network" (PMS:338-360), isolation design (84-89), capacity design (166-171, 538-542).

Status: approved by the coordinator (2026-12-11) with the rulings in §5; delivered in two PRs (PR1: net upgrades, private endpoint operations and limits, `net.upgrades`; PR2: the device-engine broker).

## 0. Scope and terms

- **Broker plan** (PMS:339-341): the kernel-resolved bundle attached to one egress operation:
  the approved destination (a reviewed host / org allowance / private endpoint alias / named
  broker), the allowed operation (`fetch`, `websocket`, `upgrade`), the credential use and the
  transfer ceilings. "Caps per plan, invocation and extension" means: per such connection, per
  invocation (or instance, see §3), and per extension across its concurrent plans. It is not a
  billing plan; the kernel has no billing plan concept.
- In scope: WebSocket (`wss:`) and HTTP/1.1 `Upgrade` from `ctx.net`, with DNS and connect checks,
  validated redirects of the upgrade handshake, caps, revocation teardown, metering; private
  endpoint aliases for upgrades with per-alias ceilings; a named device-engine broker so
  device-docker drops `rawEgress`. Owner of `config/schema.ts` and `docs/config.md` in Wave 3.1.
- Out of scope: inbound streaming/WebSocket routes (3.2b), the `web-fetch@1` stream lease
  (3.2e/4.2a), raw TCP from plugins (stays `rawEgress`), HTTP/2 client sessions (push-apns already
  brokered). Following redirects for plain `fetch` stays out (it returns or refuses 3xx today, see
  §2.3).

## 1. Today

- **In process.** `createExtensionNet` (`ctx/net.ts:248-586`) has `fetch` only. Per call: policy
  rebuilt from org allowances; no-org requests are public-only plus a private endpoint alias match
  (`matchPrivateEndpoints`, grant via lease); dispatch through `PinnedClientPool.fetchResponse`
  (serving instances) or `safeFetch`. Redirects are returned or refused, never followed;
  credentialed requests refuse redirects and strip reflected auth headers.
- **safeFetch** (`net/safe-fetch.ts:373-500`): URL → scheme (https; http only for an alias origin,
  allowed loopback or an exact trusted origin) → proxy decision → DNS + private check
  (`resolvePublic`) → dispatcher pinned to the checked IPs (`pinnedLookup`, the DNS rebinding
  defense; Host and SNI keep the name) or the CONNECT proxy → `redirect: "manual"`.
- **Isolated.** `childNet.fetch` → `net.fetch` RPC → broker (`isolated/broker.ts:476-532`) →
  `ctx.net.fetch` with the org, the credential and the authority signal. Request bodies buffered
  (64 KiB), response bodies pulled in 64 KiB chunks, 4 stream handles per invocation, all closed at
  invocation end; full `net.fetch` only in org mode. Destination check: `isolatedDestinationAllowed`
  (reviewed `permissions.network` + the org's trusted origins / private hosts).
- **Private endpoints** (`net/private-endpoints.ts`, `config/schema.ts:1063-1107`): platform-only
  aliases `{origin, pathPrefix, methods?, plugins, allowLoopback}`, no-org requests only, Engine API
  port refused on any host (config and runtime), bootstrap preflight and health gaps. No upgrade
  operation, no caps.
- **Caps.** None on egress: `net_bytes_in/out` are metered per (org, plugin) for isolated work
  only; the pool caps clients (64, 16 per tenant). Long-lived precedents: the pool's authority
  signal teardown and 5-minute progress timer; `device-access/viewer.ts` (`ws` with ping/pong,
  `maxPayload`, backpressure).
- **Who needs it** (P1.2b): slack Socket Mode and lark long connection (`wss:`), device-docker
  (Docker Engine over `tcp://`/`unix://`, attach/exec use `Upgrade: tcp`). All run in process
  (channel@1 and device-provider@1 are not isolatable).

## 2. Design

### 2.1 SDK surface (`ExtensionNet`, additive)

- `ctx.net.websocket(url, opts?) → Promise<ExtensionWebSocket>`: `opts` = `{ protocols?, headers?,
  orgId?, secretRef?, signal? }`. `ExtensionWebSocket` is a small, WHATWG-shaped object (`send`,
  `close(code, reason)`, `binaryType`, events `open|message|close|error` via `addEventListener`
  and an async iterator of messages), enough to hand to client libraries that take a WebSocket
  factory or class. Resolves after the handshake (101), rejects with `NetDeniedError` or a
  handshake error.
- `ctx.net.upgrade(url, init) → Promise<{ status, headers, socket: ExtensionDuplex }>`: an HTTP/1.1
  request with `Connection: Upgrade` and the given `Upgrade` token; on 101 a byte duplex
  (`ReadableStream`/`WritableStream` pair plus `close()`); any other status returns the response
  like `fetch` (no duplex).
- `ctx.net.deviceEngine(name) → DeviceEngineClient` (§2.6): `fetch` and `upgrade` bound to one
  named broker.
- Declarations: no new permission for upgrades to a reviewed `permissions.network` host (the
  destination is what is reviewed); a private endpoint alias must allow the operation (§2.5); the
  device engine needs `permissions.net.deviceEngine: [{ name, purpose }]` (sensitive key
  `permissions.net.deviceengine:<name>`).
- The SDK API report changes: 3.1a owns that file in Wave 3.1, so whichever lands second rebases.

### 2.2 Checks at DNS and connect time

One connector for fetch and upgrades (`net/upgrade.ts`, sharing `safeFetch`'s checks):
1. URL: `wss:` (or `https:` for `upgrade`); `ws:`/`http:` only where `safeFetch` already admits
   http (an alias origin, allowed loopback, an exact trusted origin).
2. Destination authorization before any I/O: in process, the same policy as `fetch` (org allowances
   with `orgId`; without it, public or an alias that allows the operation); isolated, also
   `isolatedDestinationAllowed`.
3. DNS: `resolvePublic` once; the socket connects only to the checked IPs (`pinnedLookup`), Host
   and SNI keep the name, so a rebinding answer after the check cannot be reached. Link-local and
   metadata always refused; loopback only for an alias with `allowLoopback`.
4. Proxy: `wss:`/`https:` upgrades go through the CONNECT tunnel when `net.httpsProxy` applies
   (same `bypassesProxy`); the tunnel target is the hostname, the proxy enforces its own policy.
5. Connect timeout and handshake timeout (bounded, §3), then the response is checked: 101 with a
   matching `Sec-WebSocket-Accept`/`Upgrade` token, negotiated protocol among the requested ones,
   no extensions other than permessage-deflate with bounded window (or none, decided in
   implementation).

### 2.3 Redirects of the handshake

- The upgrade handshake follows same-origin redirects only (on request, ≤ 3, each hop authorized
  and checked); a cross-origin redirect is refused (`net.redirect`, naming the target origin).
  RFC 6455 clients do not follow handshake redirects, and a cross-origin hop would carry the
  extension's headers, subprotocols and credential to another server and leave the first origin's
  caps (review of #1840, M1/M2; coordinator ruling 2026-12-12).
- A same-origin hop re-runs §2.2 steps 1-5 (a new authorization, DNS check and pin); when it lands
  under another alias of the same origin (another `pathPrefix`), the concurrency reservation moves
  to that alias (refused with `egress.upgrade_limit` when it is full). Reflected auth headers are
  stripped as in `fetch`.
- `fetch` keeps returning/refusing 3xx (unchanged); the spec's "validated redirects" are met by the
  upgrade handshake here and by `fetch`'s caller handling `redirect: "manual"` responses. Noted as
  a follow-up if a plugin needs followed fetch redirects.

### 2.4 Lifecycle, caps and metering

**Ownership.** An in-process upgrade belongs to the extension instance that opened it (its `ctx`).
It closes on: the caller's `signal` or `close()`; the instance's `ctx.signal` (unload, reload,
disable); the plan's ceilings (below); revocation (below); kernel shutdown. Close codes are
kernel-chosen (`1001` going away, `1008` policy, `1009` too big, `1011` error).

**Revocation.** `fenceExtensionNet(org)` (already called by `revokeIsolatedInvocations` and the
lease paths) also closes the instance's open upgrades for that org (or all for a no-org/whole
revocation); an alias connection also follows the alias grant's lease signal (the
`authoritySignal`), and a revoked `permissions.net.deviceengine:<name>` closes that broker's
connections. Revocation closes, it never waits for the plugin.

**Caps** (config §2.5; defaults in parentheses):
- per plan (one connection): max message bytes (1 MiB), max bytes in / out per connection
  (unbounded by default, per-alias ceiling allowed), idle timeout without traffic in either
  direction (5 min, with kernel ping every 30 s for WebSockets so a quiet live connection is not
  idle), optional max duration (none by default; per-alias), handshake timeout (10 s);
- per invocation: concurrent upgrades opened within one isolated invocation (4, the stream handle
  budget); in process an instance is the owner, so this is per instance per org (16);
- per extension (per replica, across its plans): concurrent upgrades (32), and bytes per window
  (a token bucket on bytes in+out, 64 MiB/min, refusing new sends with backpressure rather than
  dropping);
- per org: concurrent upgrades across extensions (64), so one org cannot hold every socket.
Exceeding a connection cap closes that connection (`1008`/`1009`); exceeding a concurrency cap
refuses the new upgrade with `NetDeniedError` code `egress.upgrade_limit`.

**Backpressure.** Reads pause when the plugin does not consume (bounded buffer, 1 MiB), writes
await the socket drain; the kernel never buffers unboundedly.

**Metering.** `net_bytes_in/out` per (org, plugin) count upgrade traffic too, and in-process
egress starts being counted the same way (no-org work recorded under the deployment); the
counters remain measurements, the caps above are the enforcement. Metrics: open upgrades by
(plugin, kind), closes by reason.

**Isolated tier.** In 3.1c an isolated child may open upgrades only within an invocation (the
connection is an invocation handle like `net.read` streams: closed at invocation end, bounded by
the invocation deadline, counted against the 4 handles), carried by write/read frames over the
existing RPC (1 MiB writeBytes). Long-lived upgrades from isolated code wait for a host model that
outlives invocations (gateway-paired hosts, later wave); until then the child gets
`egress.upgrade_unavailable` for an upgrade outside an org invocation. Decision requested (§5).

### 2.5 Configuration (owner: `config/schema.ts`, `docs/config.md`)

- `net.privateEndpoints.<alias>` gains `operations: ("fetch"|"websocket"|"upgrade")[]` (default
  `["fetch"]`; existing configs unchanged) and `limits?: { maxConnections, maxBytesIn, maxBytesOut,
  maxDurationSeconds, idleSeconds }` (the alias's per-plan ceilings; caps can only tighten the
  defaults). `upgrade` aliases also list the allowed `Upgrade` tokens (`upgradeTokens`, e.g.
  `["tcp"]`). Methods keep applying to fetch.
- `net.upgrades` (platform-wide defaults and ceilings): `{ handshakeTimeoutMs, idleSeconds,
  pingSeconds, maxMessageBytes, perInstancePerOrg, perExtension, perOrg, bytesPerMinutePerExtension
  }`.
- Org level: no new org setting for destinations (orgs keep `trustedOrigins` /
  `allowPrivateHosts`). A super admin may lower an org's upgrade concurrency through the existing
  capacity overrides (`capacity-overrides.schemas.ts`, per org: add `maxUpgrades`), never raise it
  above `net.upgrades.perOrg`.
- `net.deviceEngines.<name>` (§2.6). All config is platform-only, validated at load (unknown
  operations, a device engine on the isolation Engine's address, an alias of the Engine API port
  keep being refused).

### 2.6 Named device-engine broker

- Config: `net.deviceEngines.<name> = { endpoint: "tcp://host:port" | "unix:///path", plugins:
  [...], identity: { engineId?: string }, apiPrefix: "/v1.44", allowedPaths?: [...] }`.
- The kernel speaks HTTP/1.1 to that endpoint only (fetch and `Upgrade: tcp` for attach/exec),
  never to any other host or socket, never to the isolation supervisor's Engine:
  - at load: refused when it equals `extensionHost.isolation.engineUrl` or its socket;
  - at first use and on reconnect: `GET /_ping` then `GET /info`, refused when the Engine `ID`
    equals the isolation Engine's ID (the supervisor's probe knows it) or differs from a configured
    `identity.engineId`. This is the "identity check, not a plain alias" the plan asks for, so the
    compose stack's device proxy on :2375 works without an alias on the Engine port.
- The plugin calls `ctx.net.deviceEngine("docker")` (declared `permissions.net.deviceEngine`), gets
  `fetch` and `upgrade` with paths relative to the endpoint; request paths are confined to
  `apiPrefix` (and `allowedPaths` when set). The existing sandbox-proxy HAProxy policy stays the
  outer filter.
- device-docker then drops `rawEgress` (plugins repo, after the core release).

## 3. Tests

- **Unit (net):** a fake WebSocket server (`ws` on 127.0.0.1 via the `testResolution` seam with
  a test CA, as push/identity tests do) and a fake upgrade server: undeclared host refused before
  connect; private / link-local / metadata refused; DNS rebinding (resolver answers public, then
  private: the socket still dials the checked IP); proxy CONNECT path; handshake timeout; bad
  `Sec-WebSocket-Accept`; same-origin redirect followed with per-hop recheck, cross-origin redirect
  refused before the other origin is contacted, a same-origin hop under another alias moves the
  reservation, 4th hop refused; caps (message too big →
  1009; bytes per connection; idle with ping keeping a live connection; per-instance / extension /
  org concurrency → `egress.upgrade_limit`); backpressure (a slow consumer pauses reads); abort,
  `ctx.signal`, revocation (`fenceExtensionNet` closes with 1008), alias lease revocation closes.
- **Private endpoints:** an alias without `websocket` refuses; with it, admits only listed
  plugins; `upgradeTokens`; alias limits tighter than defaults; config load refusals.
- **Device engine:** a fake Engine (`/_ping`, `/info`, attach upgrade): identity equal to the
  isolation Engine → refused; mismatched `engineId` → refused; paths outside `apiPrefix` refused;
  undeclared name refused.
- **Kernel level (in-process plugin):** a fixture extension opening a WebSocket through
  `ctx.net.websocket` against the fake server: messages both ways, revocation of its network key
  closes it, disable/reload closes it, metering rows.
- **Isolated tier:** with `@capybara-hq/testing/isolation` (isolation-load container test): an
  isolated fixture opens an upgrade within an org invocation through the broker (frames both
  ways), the connection closes at invocation end and on revocation, an upgrade outside an org
  invocation is refused with `egress.upgrade_unavailable`, the sandbox still has no network.
- **Plugins repo (after release):** slack/lark switch Socket Mode / long connection to
  `ctx.net.websocket` and drop `rawEgress`; device-docker uses `ctx.net.deviceEngine` and drops it;
  their live/kernel tests.

## 4. Files and conflicts

- 3.1c: `ctx/net.ts`, `net/safe-fetch.ts` (shared checks extracted), new `net/upgrade.ts`,
  `net/websocket.ts`, `net/device-engine.ts`, `net/proxy.ts` (CONNECT for upgrades),
  `net/private-endpoints.ts`, `config/schema.ts`, `config/load.ts`, `docs/config.md`,
  `docs/deploy/upgrade.md`, `extensions/isolated/broker.ts`, `child-streams.ts`, `rpc.ts` frames
  (if isolated upgrades are approved), `capacity-overrides.schemas.ts`, `usage.ts`, SDK
  `net.ts`/`permissions.ts`/`permission-catalog.ts`.
- 3.1a: SDK API report (owner) → rebase whichever lands second; `docs/deploy/README.md` sizing
  (3.1c doesn't touch it). No other overlap.
- 3.1b: `engine-*.ts`; 3.1c reads the isolation Engine's identity from the supervisor probe, not
  from those files. If 3.1b adds node-budget config to `config/schema.ts`, 3.1c owns the file:
  3.1b's fields go in through 3.1c's PR or a follow-up on top.
- Later waves touching the same files: 3.2e/4.2a (`child-streams.ts`, `rpc.ts`), 4.2b (isolated
  upgrades over the RPC, `child-streams.ts`, `rpc.ts`, `broker.ts`).

## 5. Rulings (coordinator, 2026-12-11)

1. Isolated upgrades: refused in 3.1c with an actionable `NetDeniedError`
   (`egress.upgrade_isolated_unsupported`), with tests. Invocation-scoped isolated upgrades are part
   of plan row 4.2b (`channel@1` over RPC: channels such as Slack and Lark need the long
   connections), not a task of their own. §2.4's isolated paragraph is superseded.
2. `fetch` keeps returning or refusing 3xx. "Validated redirects" are the upgrade handshake's
   (§2.3; same-origin only since the 2026-12-12 ruling); a plugin that follows a redirect itself makes a new `fetch`, which is authorized and
   checked again. The spec wording says so.
3. The defaults in §2.4 stand; the per-org cap lives in the capacity overrides (lower only, never
   above `net.upgrades.perOrg`). The 32 concurrent and the 64 MiB/min byte bucket apply to upgrade
   connections only, never to `fetch` (a test proves it). In-process egress starts being metered.
4. Device engine identity: the address check at load plus the Engine ID comparison with the
   isolation Engine at first use and on reconnect, with an optional configured `engineId`. On a
   host without isolation there is no Engine to compare with (stated in the PR). The `/_ping` +
   `/info` result expires and is checked again on reconnect; `allowedPaths` defaults to the paths
   device-docker uses.
5. Two PRs: PR1 (net upgrades, private endpoint `operations`/`upgradeTokens`/`limits`,
   `net.upgrades`), PR2 (device-engine broker). Both are reviewed independently; merge on ci-ok and
   isolation-load green. The plugins side (slack, lark, device-docker dropping `rawEgress`) follows
   the core release under P3.1/P3.2.

## 6. PR2 review decisions (2026-12-12)

These limits supersede §2.6 and §5.4 where they differ. The SDK contract lands first for
independent review. The kernel follows on the same branch. Neither step changes the proxies.

- Optional `ctx.net.deviceEngine(name)` returns a client bound to a platform destination.
  A manifest may declare up to ten unique names with bilingual purposes alongside private
  aliases. Each requires its own sensitive, blocking `permissions.net.deviceengine:<name>`
  grant and operator plugin allowlist entry. A declaration cannot move a revision into
  full access. Isolated calls fail closed. Check live authority on each operation.
- Paths include the API version. The client supplies no URL, socket, headers, credentials,
  redirect policy or org override. The kernel validates request and response framing,
  methods, paths, queries and JSON. Only the existing POST exec start route may switch to
  TCP. Return the guarded duplex only after a validated 101. No attach or raw socket.
  Never expose probe responses or Engine IDs through the client, logs or errors.
- Require fresh measured identity at first use and on reconnect. A pin is an additional
  constraint. Only a host genuinely without isolation may skip the isolation comparison.
  Unknown, missing or equal identities fail closed. One connection to a proxy does not
  prove that probes and operations reach the same backend. Refuse without that proof.
- The Compose sandbox proxy rejects /info and the isolation guard omits ID. Keep both
  filters intact. A backend-bound identity probe requires separate review. Default Compose
  acceptance remains open, as do provider migration and removal of rawEgress.
- Use fake Engines only. Assert zero dials on policy failures, zero business requests on
  probe failures or identity mismatches, fresh checks after reconnect, teardown and limit
  release on revocation, no identity disclosure, and denial under the current Compose ACL.
  The last case documents a blocker and cannot satisfy Compose acceptance.

### 6.1 Operation inventory and acceptance

Compared the provider and HTTP client in the read-only device-docker rc.41 source snapshot
(b25820307) with the sandbox proxy ACL. Each entry below is a literal `allowedPaths`
selector. The broker adds no route when the operator supplies a selector. It matches the
method and versioned path against the built-in operation first, validates parameters and
then restricts the result to the configured set. Omission selects the full intersection.

| Selector | Condition |
| --- | --- |
| `GET /version` | Versioned provider request |
| `POST /containers/create` | One name parameter, cap- resource, restricted container body |
| `GET /containers/{container}/json` | cap- resource |
| `POST /containers/{container}/start` | No query |
| `POST /containers/{container}/stop` | t=5 |
| `POST /containers/{container}/restart` | t=0 |
| `POST /containers/{container}/unpause` | No query |
| `POST /containers/{container}/exec` | Restricted non-TTY exec creation |
| `DELETE /containers/{container}` | force=true |
| `GET /exec/{id}/json` | Lowercase 64-digit hex ID |
| `POST /exec/{id}/start` | TCP upgrade only, Detach and Tty false |
| `POST /volumes/create` | cap- volume, restricted driver options |
| `GET /volumes/{volume}` | cap- volume |
| `DELETE /volumes/{volume}` | cap- volume |
| `POST /networks/create` | cap network, bridge driver |
| `GET /networks/{network}` | cap network |
| `DELETE /networks/{network}` | cap network |
| `GET /images/{image}/json` | Image reference including registry and repository segments |
| `POST /images/create` | Single encoded fromImage parameter, JSON lines response |

The ACL also admits HEAD, kill, unversioned routes and other API versions. They stay
outside this contract. The provider uses v1.44 and has no additional route. Names outside
the ACL, unsupported options and oversized bodies remain refused. The broker alone uses
/_ping and /info for fake backend proofs. The latter remains unavailable through Compose.

Local acceptance covers all 19 templates on fake transport, negative requests and responses,
revocation during probes, before response consumption and during duplex use, and catalog
12 to 13 review invalidation without moving existing realms. Production requires online
verification for every new connection, including a backend binding independent of frontend
connection reuse. No operator assertion may substitute for it. A separate review must cover
the identity protocol, default Compose compatibility and provider lifecycle tests, including
image pulls, container creation, streamed exec, cleanup and failure recovery. No release or
provider migration until those gates pass.

### 6.2 First review fixes

- Authorize with a grant confirmed at the current epoch. If the epoch expires or moves
  throughout the bounded confirmation attempts, no device connection opens.
- Network creation accepts two bridge profiles. The shared network disables inter-container
  communication. An internal network requires Internal true, EnableIPv6 false and the
  inhibit_ipv4 option true. Mixing profiles is refused. Inspect responses keep only size
  from volume options and inhibit_ipv4 from network options. Start and stop can return
  a bodyless 304.
- Separate deadlines cap identity acquisition and probes together at 10 seconds, ordinary
  operations at 60 seconds and image pulls at 15 minutes. Only the TCP handshake uses
  net.upgrades.handshakeTimeoutMs. A validated body has a fresh 60 seconds to be read.
  The caller, context, lease and revocation fence remain effective throughout.
