---
"@capybara-hq/kernel": patch
---

An extension effect staged in a transaction (`ctx.outbox.add`, `ctx.triggers.emit` or
`ctx.inbox.post` with `tx`, in process or through the isolated broker) is checked again against
the grant of the revision serving the extension when the kernel applies it after the commit
(revocation takes effect within the 5 s grant epoch plus milliseconds). A key the super admin
revoked between staging and the commit cancels the effect (`permission_revoked`, recorded, never
retried; a retried handoff of a cancelled effect is never applied). A grant that cannot be
confirmed keeps the effect owed without spending its attempts, retried every 30 s and parked 24 h
after staging; the new `capybara.extension.effects.parked` counter reports parked effects by
`reason` (`exhausted`, `invalid`, `grant_unconfirmed`).
