---
"@capybara-hq/kernel": patch
---

In-process extensions can open WebSockets and HTTP/1.1 upgrades through `ctx.net.websocket` and
`ctx.net.upgrade`. The destination is authorized before any I/O as for `fetch` (an org's allowed
internal endpoints, public addresses, or a `net.privateEndpoints` alias whose new `operations`
include `websocket` or `upgrade` with its `upgradeTokens`), resolved once and dialed only at the
checked addresses, through the egress proxy's CONNECT tunnel when it applies; the handshake is
verified and times out; same-origin redirects are followed only on request (at most 3, each hop
authorized and checked again) and a cross-origin redirect is refused. A handshake in flight is
aborted by a revocation like a fetch. A connection belongs to its instance and closes on the caller's signal,
`ctx.signal` (1001), revocation (1008), a message over the limit (1009) and the idle timeout (the
kernel pings WebSockets). New `net.upgrades` caps (per connection, per instance and org, per
extension, per org, a byte bucket per extension) apply to upgraded connections only, never to
`fetch`; an alias's `limits` tighten them, and a super admin may lower an extension's share of an
org with the capacity override `maxUpgrades`. Isolated extensions are refused with
`egress.upgrade_isolated_unsupported`. In-process `ctx.net` egress made for an org (fetch bodies
and upgraded connections) now counts in the `net_bytes_in` / `net_bytes_out` usage counters;
egress without an org is measured by the `capybara.extension.net.bytes` metric. `ws` is now a
runtime dependency of the kernel.
