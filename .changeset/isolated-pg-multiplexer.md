---
"@capybara-hq/kernel": minor
"@capybara-hq/capybara": patch
---

Isolated extensions reach PostgreSQL through a multiplexer instead of per-lane gates. Each replica
keeps one transaction pool per isolated extension login (`extensionHost.capacity.backendsPerLogin`:
dev 2, standard 4, large 8; idle backends close after `backendIdleMs`), so the login's sessions no
longer grow with the number of lanes and orgs. A child connection authenticates with a single-use
lease token for one invocation and serves only that invocation. Before each transaction the kernel
runs `DISCARD ALL` and sets the org scope and the plugin's search path. Transaction pooling refuses,
with an SQLSTATE and a hint, what would outlive a transaction: named prepared statements and portals,
the function call protocol, `COPY`, `LISTEN`, session `SET` / `RESET`, `DISCARD`, SQL `PREPARE`,
`LOAD`, cursors `WITH HOLD` and session advisory locks; use `SET LOCAL`, `ctx.lock` or
`pg_advisory_xact_lock`. The kernel cancels transactions past the login's statement or
idle-in-transaction timeout, and closes a connection that holds too much unfinished input (a batch
past 1024 messages or 16 MiB before Sync, or not completed in time). Borrows queue per org in turn,
at most 32 per org and 128 per pool, then are refused with `53300`; client input held in the kernel
is bounded per lane (64 MiB) and per multiplexer (256 MiB), and a message must arrive whole within
30 s. Size each login's
`db.extensionConnectionLimit` to `replicas × backendsPerLogin + db.extensionPoolMax + 3`
(docs/deploy/README.md); a draining revision shares that budget with its successor.
