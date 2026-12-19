---
"@capybara-hq/kernel": patch
---

`ctx.net.websocket` no longer drops frames that arrive together with the handshake's answer. The
socket stays paused from the handshake until the kernel's wrapper listens, so a server that sends
right behind its `101` (a Slack Socket Mode server flushing envelopes it queued for the app) is
read in full. Before, a gateway that took over a Slack connection could lose those envelopes,
and they stayed unacked on an open socket (plugins#546).
