# Admin Read-only Details Implementation Plan

**Goal:** Implement the selected layouts from
[the design](../specs/2026-12-04-admin-read-only-details-design.md).

- Use DetailPage and ContentSection for both detail views. Document the layout and the danger
  header action in the design system spec.
- Update the agent view, locales and regression tests. Check long instructions, skills in both
  scopes, eight visible names, the inline empty states and the danger action.
- Update the connector view, locales and regression tests. Check tool columns, raw identifier
  search, filters and page reset. Use the shared DataTable compact grouping and client paging.
- Run the targeted tests and the fast verification suite, add a changeset and run the visual
  update workflow if screenshots change. Open the PR and wait for required checks.
