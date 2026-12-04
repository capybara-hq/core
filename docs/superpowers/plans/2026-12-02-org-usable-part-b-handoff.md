# Batch 5 Part B handoff

Start from the latest core `origin/main` after A4. Follow [Part B of the approved plan](2026-12-02-org-usable.md)
and the [design](../specs/2026-12-02-org-usable-design.md). The evaluator, independent extension switch,
and per-org plugin effects are already in the kernel.

## APIs available today

| Surface | Existing routes under `/api/v1` |
| --- | --- |
| Org Plugins | `GET /orgs/:orgId/catalog` and `/catalog/:itemId`, `PUT /orgs/:orgId/catalog/:itemId/switch`, `GET /orgs/:orgId/plugin-installs` |
| Org Extension tab and components | `GET /orgs/:orgId/extensions`, `PUT /orgs/:orgId/extensions/:extension`, `GET/PUT/DELETE /orgs/:orgId/extensions/:extension/overrides`, `POST .../overrides/take`, `GET /orgs/:orgId/components`, `PUT /orgs/:orgId/components/:kind/:id/switch` |
| Platform Plugins and Extension tab | `GET /admin/catalog/items` and `/admin/catalog/items/:id`, `POST .../scope/preview` and `PUT .../scope`, `GET /admin/extensions`, `GET /admin/extensions/counts/orgs?names=...` (20 names max), `GET /admin/extensions/:name`. Deployment config uses `GET/PUT/DELETE /admin/extensions/:name/config`. Existing extension approval, enable and disable actions stay under `/admin/extensions/:name`. |
| Requests and inbox | The item-based request is `POST /orgs/:orgId/catalog/:itemId/requests`. Decisions use `POST /orgs/:orgId/catalog-requests/:id/decide` and the org inbox is `GET /orgs/:orgId/inbox`. Keep the existing org-to-platform flow. |

Reuse the shared schemas, query cache and paired Platform operations. Add the planned
`POST /orgs/:orgId/catalog-requests/enable` and `plugins.request-enable` in Part B. Both take an
authorized picker subject. Reuse the existing decision route and its Platform operation.

## Roles, layout and request states

- **Org admin** gets one Plugins surface. Overview owns the bundle switch and its confirmation.
  The Extension tab owns the independent extension switch and org configuration. Show intent
  separately from pending effects, failed setup, and needs configuration. Lock builtin rows.
- **Super admin** manages Platform scope and organization diagnostics in Plugins and deployment
  state, permissions, and configuration in the Extension tab. Keep marketplace and source
  management. Group the Platform nav into Operations, Access, Capabilities, and Settings.
  Extensions without a canonical bundle get a Plugins detail entry with an Extension tab.
- **Members and guests** have no plugin or extension management routes or prefetch. An eligible
  member who meets an offered off item in a connector, agent-template, or model picker can choose
  **Ask to turn on** / **申请启用**. The kernel resolves the switch, returns the pending request on
  duplicates and rechecks authorization and target at approval. Org admins decide in their inbox.
  Notify the requester and invalidate the picker when decided. Cancel a pending request if its
  target changes. Hidden, blocked, unshared, and builtin-locked entries cannot request enablement.
  Existing contribution-page audiences stay in effect.
- **Layout A** uses the detail nameplate, tabs, and a single column with the design Switch and
  configuration first, then summary facts. The shell provides compact back. Use design components
  through expanded, medium, and compact, with bilingual capability labels.

The rendered reference is [the Layout A mockup](../specs/2026-12-02-org-usable-mockups.html).
See the [org admin](../specs/2026-12-02-org-usable-org.png),
[super admin](../specs/2026-12-02-org-usable-admin.png), and
[member picker](../specs/2026-12-02-org-usable-member.png) captures.
