---
"@capybara-hq/kernel": minor
---

Revocation is enforced (extension permission model plan task 1.5a, part 2a): within 5 seconds on
every replica a revoked key is refused, its handles close and its registrations are withdrawn, a
revoked whole grant or server full access the remaining grant cannot run without unloads the
extension, a browser kill stops the revision's client code, and a whole-grant revocation disables
the extension's database login. A key serves only while the revision's grant serves it: a
capability the extension did not declare (`ctx.kv`, `ctx.lock`, `ctx.bus`, `ctx.queue`,
`ctx.outbox` included) is refused. A config-declared extension's permission lease follows its
exact revision's grant. The revoke result drops its `enforced` field, and the
`REVOCATION_ENFORCEMENT` test seam is gone.
