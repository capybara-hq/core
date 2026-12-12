---
"@capybara-hq/kernel": minor
"@capybara-hq/capybara": patch
"@capybara-hq/testing": minor
---

Isolated extensions with database access can run on managed PostgreSQL (RDS, Cloud SQL) without a
Unix socket: `extensionHost.isolation.postgresSocket` is optional, and without it the kernel's
PostgreSQL multiplexer connects over TCP to the host and port of `db.url` with TLS and full
verification (`sslmode=verify-full`, `sslrootcert`). Any other `sslmode` or an unreadable
`sslrootcert` refuses isolated starts with an actionable error; plain TCP is only for a loopback
host under `net.allowInsecureLoopback`. Cancel requests go over TLS too, with 3 s to be confirmed
over TCP; a backend destroyed for an unconfirmed cancel counts in
`capybara.isolation.pg_cancel_unconfirmed`. A certificate that fails verification after
`sslrootcert` changed re-reads the file once and retries once (a CA rotation). `startTestPostgres` and
`startPostgresContainer` take a `tls` option (`ssl=on` with a test certificate).
