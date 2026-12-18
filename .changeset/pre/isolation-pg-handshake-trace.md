---
"@capybara-hq/kernel": patch
"@capybara-hq/testing": patch
---

Isolation diagnostics: each child connection's handshake on a lane's PostgreSQL socket (socket
accepted, startup read, lease token issued, token verified, ReadyForQuery sent) is published on
`capybara.isolation.pgConnect`, and the isolation load harness splits it per call into startup,
lease, auth and ready times (#1519).
