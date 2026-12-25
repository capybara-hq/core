# Stage 08 A · Foundations

Implements [section A and the delivery gates](../specs/2026-12-25-capybara-design-upgrade-design.md).
Start after the planning PR merges and implementation is authorized. Ship a usable component
catalog and theme update independently of the page migration. Paths below are relative to core.
D is packages/design/src and T is packages/design/test.

## Sequence

1. **A1 · Semantic mapping. Design owner, normal.** Read docs/design/tokens.json and the existing
   theme aliases in D/theme.ts. Extend T/tokens.test.ts with composited surface pairs first.
   Prove the light panel with small accent text fails, then assert the intended foreground
   passes. Test both solid accent foregrounds, disabled/selected differentiation and plugin
   overrides. Update the source, run pnpm gen:tokens and inspect D/styles/tokens.css and D/tokens.ts
   for unrelated drift. Preserve public names. Document old and new pairings in docs/design/spec.md.
2. **A2 · Control families. Design owner, normal.** Consume A1 in D/controls/button.tsx,
   D/controls/inputs.tsx and D/styles/controls.css. Deliver matched input, select, icon, text,
   primary, secondary and destructive variants. Add T/control-family.test.tsx for accessible
   pending and disabled actions, names and focus. In the browser measure neighbouring controls
   at all three sizes, compare before/after loading widths and check the selected dark control
   in grayscale. Preserve keyboard activation and avoid motion on open.
3. **A3 · Raised surfaces. Design owner, normal.** Apply A1 and A2 to D/overlays/dialog.tsx,
   D/overlays/menus.tsx and D/styles/overlays.css. Expand T/overlays.test.tsx,
   T/dialog-compact.test.tsx and T/overlay-history.test.tsx. Assert search navigation skips
   disabled choices, Escape dismisses only the top layer, focus returns and Back closes a
   narrow overlay. Measure trigger position through open/close and check a long form at 200%.
4. **A4 · Reference examples. Catalog owner, normal.** Consume A2 and A3 in D/display/empty-state.tsx,
   D/reference/sections.ts and D/fixtures. Verify the existing apps/web/src/app/dev/ui/[[...slug]]/page.tsx
   host renders default, no-match, forbidden, pending, error and retry states. Extend
   T/spec-tables.test.ts for documented inventory where applicable and add T/empty-state.test.tsx
   for distinct icons, named actions and no decorative duplicate announcement.

## Gates shared by A–D

- Rebase the plan on current paths and inspect concurrent ownership before each worktree.
  One writer integrates shared exports, stylesheets, locale files and generated artifacts in order.
  Each task starts with a failing assertion for changed behavior or a reproducible browser
  discrepancy. Run pnpm exec vitest run with its named files from the repo root, then review
  actual rendering. Keep red and green evidence. Review high-risk tasks individually before
  consumers, normal tasks by area and documentation or test-only changes by the coordinator.
- Run pnpm lint, pnpm typecheck, pnpm check:web-ui, pnpm check:i18n and pnpm verify --fast
  before pushing core. Use the target repository's own verification for plugins. Include package
  changesets when required. Any new automated rule needs a failing negative fixture first,
  tools/checks/README.md coverage and a documented CI selection decision in tools/ci/README.md
  and tools/ci/src/affected.ts where selection changes.
- Attach the spec's evidence matrix and whole-branch review to each delivery. Use visual-update
  and reference-update workflows exclusively for baselines and reference assets. Inspect every
  changed surface before accepting updates. Require issue-linked and ci-ok before core merge.
  Stop the next batch on regression. Revert the affected batch and its dependent changes in
  reverse order, regenerate derived files from the restored source and rerun the failing cases.
  Keep previous public consumers working by reverting dependent releases first.
