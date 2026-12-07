---
"@capybara-hq/plugin-sdk": patch
---

Documents that every kernel capability an extension uses (`ctx.kv`, `ctx.lock`, `ctx.bus`,
`ctx.queue`, `ctx.outbox`) must be declared: from plan task 1.5a an undeclared one is refused.
`ExtensionPermissionError` takes an optional message, so the kernel can say why a permission is
refused: not declared, revoked by the platform, or not confirmable right now.
