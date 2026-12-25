# Stage 08 D · Core and official plugin adoption

Use [section D and acceptance](../specs/2026-12-25-capybara-design-upgrade-design.md) after C
and the [shared gates](2026-12-25-capybara-design-foundations.md). R is apps/web/src/app/(app),
V is apps/web/test. Separate core and official plugin worktrees, diffs and release evidence.

1. **D1 · Detail pages. Core Web owner, normal.** Compose B templates in R/agents/[id]/view.tsx,
   R/devices/[id]/view.tsx and R/settings/audit/view.tsx with apps/web/src/components/audit-log.tsx.
   Keep page styling in design. Extend V/device-page.test.tsx and add V/detail-density.test.tsx.
   Test a very long summary, absent description, short device action with expanded help, nested
   navigation, cursor loading and a narrow audit row. Verify action location and accessible
   full text as content varies. Confirm no duplicate page heading or redundant help.
2. **D2 · Plugin scope. Core Web owner, high, review alone.** Use the existing role gates in
   R/plugins/[itemId]/view.tsx, R/admin/plugins/[itemId]/view.tsx and their matching route
   prefetch entries. Deliver a consistent heading, readiness and permissions for single and
   multi-component plugins. Extend V/plugin-page-frame.test.tsx, V/plugin-page-hidden.test.tsx
   and V/plugin-review-provenance.test.tsx. Compare member, org admin and super admin requests.
   Assert no management prefetch or secrets for members, no platform actions by org role alone
   and no omission of high-impact confirmation or provenance.
3. **D3 · Forwarding audit. Plugin-client owner, high for public changes, review alone.** Map
   the components D1/D2 use to packages/plugin-client/src/design.ts, slots.generated.ts and
   ui-parts.generated.ts. Exercise full-page examples with the fake host and Web host. Prefer
   existing exports. If a forwarded contract is missing, review it first, update the source,
   run pnpm gen:plugin-client and include the client changeset. Run pnpm check:plugin-client-api,
   pnpm check:ui-slots and pnpm check:api-changeset --base origin/main. Assert parity without
   a runtime design import in the published client. Document reusable recipes in docs/design/spec.md.
   Wait for compatible host and client availability before consuming new surfaces.
4. **D4 · Project paging. Collaboration owner, normal, official plugins repository.** Consume
   the forwarded list and navigation contract in plugins/collab/src/client/items-table.tsx.
   Replace component-only paging with URL state. Inspect the existing navigation capability
   before adding any API. Extend plugins/collab/test/client/pages.test.ts and states.test.ts.
   Open project cards, enter a project, filter, visit page two, open an item, go Back and reload.
   Assert project, page and filter survive, Back restores the scroll anchor and a narrower filter
   resets an invalid page. Check 390 and 1440 px with real host navigation.
5. **D5 · Memory controls. Memory owner, normal, official plugins repository.** Use supported
   component slots in plugins/memory/src/client/page.tsx. Inspect plugins/memory/client/styles/memory.css
   for the current visualization boundary. Keep diagram-specific styling within its permitted
   surface. Extend plugins/memory/test/client.test.ts and verify in the real host that toggling
   legend and actions leaves diagram height and selected node position stable. Check focus,
   dismiss, zoom and touch at narrow widths. Record a missing slot under D3 if required.
6. **D6 · Coverage and release evidence. Coordinator, docs and tests only.** Inventory
   apps/web/src/app routes and plugin full pages at the delivery revision. Add the coverage
   matrix to docs/design/spec.md and representative navigation checks to
   apps/web/e2e/design-adoption.spec.ts. Include login, invite, identity, settings, channels,
   connectors, evaluation and denied or unavailable states. For each row record template,
   fixture, role, locale, viewport, theme, interaction, result and evidence link. Group only
   identical template behavior. Investigate every unexplained difference before accepting
   baselines. Track any missing data or behavior separately with owner and user impact.

Release core prerequisites first and official consumers second. Verify the published client
against a compatible host before plugin rollout. Revert consumers first on incompatibility.
Stage 08 closes only after actual acceptance evidence and the agreed delivery gates are complete.
