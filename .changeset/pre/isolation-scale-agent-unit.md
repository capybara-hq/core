---
"@capybara-hq/capybara": patch
"@capybara-hq/testing": patch
---

The 4.3b scale agent runs as a socket-activated systemd unit (#1519): `docker/isolation-host/setup.sh
scale-agent` installs `capybara-scale-agent.socket` and `capybara-scale-agent@.service` (the load
account, `capybara-kernel.slice`, a read-only file system but the guard state directory, a private
`/tmp`) and the root-owned forced command that relays the controller's SSH session to it;
`rollback-scale-agent` removes them. The agent speaks over that session's stdio only: no loopback
listener, tunnel or bootstrap token. `scale-smoke-entry.ts` proves the wiring with one small step
and no rating.
