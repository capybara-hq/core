# Browser viewer session binding

Implement [#1955](https://github.com/capybara-hq/core/issues/1955) per [the approved design](https://github.com/capybara-hq/core/pull/1965).

1. Test signed viewer proofs and embed route isolation. Issue a short-lived Redis binding for session-backed conversation embeds with approved device services. Carry it through the authenticated route invocation only. Keep SDK signatures unchanged.
2. Require scope and live owner session on mint. Verify the proof before consuming the ticket with a Redis compare-and-delete. Forward the authenticated record across the existing hop and recheck session and account with access on the serving replica.
3. Deliver the pair on web initialization and renewal. Preserve the fixed protocol and proof on upgrade, redact them from logs and echo only the fixed protocol. Test direct, proxy and remote paths, expiry, revocation and concurrent admission.
4. In plugins/browser, snapshot each pair and discard stale ticket responses. Test renewal, reconnect and lack of proof. Refresh the panel on release and smoke-test a running service through the switch.
5. Send core and plugins diffs for first review. Stage core and web with phase 3. Build Browser on the phase 3 SDK RC in the provider train, then pin the published plugin in core before the device release. Deploy together. No old-format reader.
