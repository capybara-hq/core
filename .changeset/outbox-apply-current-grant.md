---
"@capybara-hq/kernel": patch
---

An extension effect staged in a transaction (`ctx.outbox.add`, `ctx.triggers.emit` or
`ctx.inbox.post` with `tx`, in process or through the isolated broker) is checked again against
the revision's current grant when the kernel applies it after the commit. A key the super admin
revoked between staging and the commit cancels the effect (`permission_revoked`, recorded and
never retried); a grant that cannot be confirmed keeps it owed and retried.
