# Stage 08 B · Workspace and templates

Apply [section B](../specs/2026-12-25-capybara-design-upgrade-design.md) after A.
Use [shared gates and path aliases](2026-12-25-capybara-design-foundations.md).
Ship unchanged page APIs where possible. Test the existing count rule before altering layout.

1. **B1 · Frame. Shell owner, normal.** Consume the existing size class and shell environment in
   D/shell/app-shell.tsx, band-search.tsx, drag-fill.tsx, native-strip.tsx and D/styles/shell.css.
   Preserve window exclusions and search hit testing across resize. Extend T/shell.test.tsx,
   T/compact-shell.test.tsx and T/shell-environment.test.tsx. At identical window widths compare
   browser, macOS and Windows. Verify drag starts only in unused space, buttons remain clickable,
   intermediate search follows shell state and the browser never receives desktop-only controls.
   Do not change the shell bridge or security capabilities.
2. **B2 · Section rhythm. Template owner, normal.** Feed B1 available width into D/templates/
   detail-page.tsx, form-page.tsx, settings-page.tsx and section-layout.ts plus D/styles/templates.css.
   Keep the count local to the active tab. Extend T/section-layout.test.tsx and
   T/mixed-sections.test.tsx with 1, 2 and 3 siblings, a hidden sibling and Settings. Check
   viewport 840/841 crossed with body 791/792. Measure equal tab edges, a single 24 px gap,
   preserved action alignment and full disclosure of long summaries after keyboard activation.
3. **B3 · Collections. Table owner, normal.** Consume B2 width and A controls in D/table/DataTable.tsx,
   D/table/compact-rows.tsx, D/display/pagination.tsx, D/styles/table.css and D/styles/list-page.css.
   Produce stable toolbar, selection and footer geometry. Extend T/table.test.tsx,
   T/data-table-compact.test.tsx and T/table-paging.test.tsx. Test 0, 1, page-size and page-size+1
   results, last-page deletion, compact row actions and bulk cancellation. Compare first-row
   coordinates through selection. Sample pinned and adjacent backgrounds at the same animation
   frame on entry and exit. Verify no double footer padding and no clipped 320 px page controls.
4. **B4 · Template evidence. Catalog owner, docs and tests only.** Record the B1–B3 constraints in
   docs/design/spec.md and add apps/web/e2e/design-workspace.spec.ts against the catalog using
   deterministic fixtures. Assert section/card edges, keyboard return, reduced motion and row
   stability. Attach real desktop window and WebView checks separately. An emulated browser
   viewport cannot establish native drag or keyboard behavior.

Ship after the browser and shell rows pass. On a platform-specific failure isolate B1 and hold
dependent geometry changes until the original window behavior is restored.
