---
"@capybara-hq/capybara": patch
"@capybara-hq/kernel": patch
---

Members can ask their org admins to turn on what a picker entry needs
(`POST /api/v1/orgs/:orgId/catalog-requests/enable`, Platform `plugins.request-enable`): the
kernel resolves the owning switch (a plugin, an extension, a skill, agent template or connector
template, a model or a connector), returns the pending request on a duplicate, checks the target
again at approval and calls that switch's ordinary writer. A switch change cancels a stale
request and tells the requester. The model, connector and component lists carry
`requestable` and `pendingRequestId` on entries a member may ask for.

Migration 0233 needs no maintenance window: it backfills the target of existing enable requests
(idempotent) and rebuilds two small indexes on `catalog_requests` with a bounded lock wait.
Split-role deployments run it as `capybara_owner` as usual. Its new check requires every enable request to name
its target, so during a rolling deploy an older replica's item enable request is refused until
that replica is replaced; upgrading with the writers stopped avoids it (acceptable before 0.1.0).
