---
"@capybara-hq/kernel": patch
"@capybara-hq/testing": patch
---

Undeclared `ctx.kv`, `ctx.lock`, `ctx.bus` and `ctx.queue` are proven refused on both tiers (#1519).
Each is refused with `ExtensionPermissionError` and audited. Regression tests use the new
`isolation-undeclared` fixture, in process and isolated. The docs no longer say that these
capabilities are granted automatically.

An isolated extension's own `log.*` lines and the kernel's handler-failure warns now have separate
per-org log windows, so an extension that floods its own log cannot suppress the warns. A refused
callback list logs only the schema keys and indexes of its path: a key the child chose is written
as `<key>`.
