# Bind browser stream viewers to the minting session

Proposed for [#1955](https://github.com/capybara-hq/core/issues/1955), following [the G14 audit](https://github.com/capybara-hq/core/pull/1953) under [#1556](https://github.com/capybara-hq/core/issues/1556). This changes core and [plugins/browser](https://github.com/capybara-hq/plugins/tree/main/plugins/browser).

## Why P2

A stream URL is usable once for 60 seconds. Core checks the conversation owner, device and service, then checks access again during viewing. Today the first presenter can use the URL without proving which session minted it. Require a matching signed proof from the panel and close the viewer when that session ends. A copied URL alone or a second session of the same owner must fail. The trusted panel can still disclose its own live data. This design does not protect against compromise of the panel or theft of both credentials.

The sandboxed panel opens its own WebSocket. SameSite=Lax cookies are unreliable there and the web upgrade proxy strips cookies. Keep both boundaries. The current embed claims and `ctx.deviceAccess.streamTicket` scope lack a session binding.

## Protocol

1. **Issue a pair.** In `ui/views.controller.ts`, only an authenticated session opening an authorized conversation embed for a stream-capable contribution gets a viewer proof. Generate a random binding per issuance. Store its session ID, account, org, conversation, plugin, contribution and expiry in Redis for the embed lifetime (300 seconds). Include the binding in the signed embed and issue a separate signed proof over the same binding and scope with a dedicated viewer audience, key domain and expiry. Keep the session ID server-side. PATs, service callers, shares and platform embeds receive no viewer capability. The proof cannot authenticate API or plugin routes.
2. **Deliver and mint.** The web embed bridge sends the pair together on both `init` and `token`. The panel snapshots that pair for one connection attempt. Its POST to `/ui/stream-ticket` uses the embed as today. Core verifies the signed embed at route entry and carries its binding in kernel-owned invocation context through the isolated bridge. The browser route in `plugins/browser/src/routes.ts` calls `streamTicket` under that context. Reject missing context or any mismatch with the requested plugin, service and conversation. Resolve the binding, verify the live session belongs to the account, and run existing device and owner checks. Store the binding, session ID and proof expiry alongside the existing ticket record. Bound ticket lifetime by the earlier of 60 seconds and proof expiry. Return only the ticket URL and expiry. Never accept a session ID supplied by an extension.
3. **Upgrade.** In `plugins/browser/ui-src/panel/panel.ts`, offer the fixed WebSocket protocol `capybara.viewer.v2` first and the signed proof as a second, bounded base64url protocol value. Allow only the fixed protocol in the response. Parse the offer before protocol selection, reject malformed or duplicate values, and strip the proof from the offer before the shared socket server can echo it. Preserve the offer through `apps/web/src/lib/device-connect-proxy.ts`. Redact the protocol header at every proxy and gateway. Keep proof material out of URLs, telemetry, close reasons and logs.
4. **Admit once.** At `device-access/viewer-routes.ts` and `viewer.ts`, keep address throttling. Verify proof signature, audience and expiry, then atomically compare the binding and consume the ticket in Redis. A mismatch leaves the legitimate ticket usable. Reject replay and malformed records. Recheck scope and session liveness before routing, refunding a valid attempt only after admission. For a remote viewer, authenticate the internal hop as today and cover the complete versioned record in its authenticated envelope. Never forward the public proof. The serving replica checks the session and existing access rules before the first frame.
5. **Keep watching.** Extend `ticketCheck` with the session lookup used by `Sessions.get` and active-account checks. Check under the ticket's org scope. Close on failure, expiry, revocation or account mismatch at the next viewer check (currently at most 60 seconds plus lookup time). Never extend session lifetime. Ticket and embed expiry only bound admission. Renewal does not interrupt an admitted viewer. On reconnect, mint afresh from the latest pair. Discard a pending result if its pair changed and wait for renewal on expired proof. A revoked session must return to sign-in.

## Rollout and verification

Ship core, web and the browser plugin together in one release. A brief interruption of live viewing during deployment is acceptable. After the switch, the host refreshes open panels. Each panel reconnects to the running service with a new ticket minted from its new embed and proof pair. The gateway requires proof immediately and has no old-format reader.

Exercise a real sandboxed panel through both the web proxy and a direct gateway, including remote device ownership, renewal during mint, reconnect and a long view across embed expiry. Test missing or wrong proof, another session of the owner, wrong scope, a concurrent double open, logout before and during viewing, disabled account and unavailable session storage. Verify that rejected attempts send no frames and logs contain neither credential. In the release smoke test, keep a panel open during deployment and confirm it refreshes, mints a new ticket and resumes live viewing.

## AGENTS.md rules touched

- Extension UI keeps sandbox isolation. Embed credentials never authorize `/api`.
- Device access remains scoped to the owner's personal device. Viewing cannot start a service or widen consent.
- Multi-replica state lives in Redis and PostgreSQL. Keep org scoping and authenticated gateway hops.
- Update affected SDK reports and changesets if public contracts change. Cover the bridge, kernel and browser plugin in their respective repositories.
- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
