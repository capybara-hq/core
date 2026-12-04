---
"@capybara-hq/testing": patch
---

`startFakeModelServer` SSE responses take `intervalMs` to write one event per interval (a token
rate). `startPostgresContainer` takes `socketDir` to bind the server's Unix socket directory to the
host. Three fake extensions, `isolation-load-model`, `isolation-load-channel` and
`isolation-load-connector`, carry the workloads of the isolation-load harness
(`src/isolation-load`, run from a core checkout with `pnpm --filter @capybara-hq/testing
isolation-load`).
