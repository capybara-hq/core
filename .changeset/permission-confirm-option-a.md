---
"@capybara-hq/capybara": patch
---

The super admin's extension permission confirm page follows option A (#1512): where each realm
runs and why, permissions grouped by purpose and family with the standard ones folded, and one
acknowledgement in the action row beside 批准. The plugin's Extension tab and the 待确认 page lead
held-back revisions straight to it. The kernel's review answers each realm's `placement`, and
`PUT /api/v1/admin/catalog/items/:id/update` takes `fullAccessAcknowledgement`, approving the
target revision in the update's transaction (更新到 asks for it when the target needs full access;
the Platform tool never sends it). The design `ActionRow` gains `consent` and `note`; a compact
object row's meta line no longer starts with a stray separator.
