# Org Enable Connector Needs Implementation Plan

> **For agentic workers:** Use superpowers:executing-plans or superpowers:subagent-driven-development. Steps use checkboxes for tracking.

**Goal** — Show connector requirements during org enable and remove the ineffective built-in template create action.

**Architecture** — Project display-only needs from stored agent templates into the existing
org catalog response. Reuse the shared plugin contents rows and the existing locked component flag.

**Tech stack** — TypeScript, Nest, React, Next.js, TanStack Query, Vitest.

**Spec** — [Connector needs in the org enable review](../specs/2026-11-29-org-enable-connector-needs-design.md).

## Global constraints

Use the current catalog read permission and response cache key. Keep the agent template paths
in `agents` and use an optional additive field for the display projection. Preserve normal
creation for unlocked templates. Localize UI strings in zh and en.

## Review focus

- A plugin visible but off still shows its agent templates' needs.
- A described need exposes just the host and label, with no endpoint path or query.
- A package with no connector references keeps its current review.
- An older kernel response still renders.
- A locked built-in template does not offer creation, while an unlocked template still does.

### Task 1 · Catalog detail projection

- [ ] Add an integration test in `packages/kernel/test/catalog/org.test.ts` for an off plugin
  with an agent template that refers to a same-package template, another plugin's template,
  and an external description. For an endpoint
  `https://example.com:8443/mcp?view=all`, assert just
  `{ label: "Reporting", host: "example.com:8443" }`. Check the `agents` path and an agent
  without connector references.
- [ ] Run the test and verify that the current response lacks `agentConnectorNeeds`.
- [ ] Define the display union and optional map on `OrgCatalogDetail` in
  `packages/kernel/src/catalog/catalog-content.ts`. In `org-catalog.service.ts`, read agent
  template metadata through `readCatalogAgentTemplates` after the visibility check. Use the
  display projection as the only new response content.
- [ ] Run the org catalog test file and the relevant API parity check.

### Task 2 · Review rendering

- [ ] Add an enable review test in `apps/web/test/catalog-pages.test.tsx`. Assert that an own
  template referred to by id and by qualified id has its localized name, an external template
  keeps its reference, and a described need shows its label and host. Keep a fixture without
  the field to verify that older responses still render.
- [ ] Run the review test before wiring the new field.
- [ ] Mirror the response in `apps/web/src/lib/catalog.ts`. In
  `components/plugin-contents/from-org.ts`, pass the needs to the existing agent template
  rows. Share local template name resolution with `from-review.ts`.
- [ ] Run the web catalog tests.

### Task 3 · Built-in template card

- [ ] Extend `apps/web/test/connectors.test.tsx` with a locked on template that has no connector.
  Assert the unavailable message and absence of the create action. Keep the current unlocked
  fixture's create assertion.
- [ ] Run the connector page test before changing the card.
- [ ] Gate `createConnectorOf` in `apps/web/src/components/ComponentSwitch.tsx` on
  `!c.locked`. In the connectors page use the locked state to show a localized unavailable
  notice with the existing card components.
- [ ] Run the connector page tests, `pnpm -s verify --fast --json`, and all changed tests.
  Add the applicable patch changesets and review the final diff.
