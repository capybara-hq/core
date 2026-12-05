# Plan: permission confirm page option A (#1512)

Spec: [2026-12-05-permission-confirm-option-a-design.md](../specs/2026-12-05-permission-confirm-option-a-design.md).
One implementation PR (`feat/permission-confirm-option-a`), stacked on this docs PR. Tasks are in
waves; a wave's tasks touch disjoint files.

## Wave 1 (parallel)

1. **Design: ActionRow `consent` / `note`** (`packages/design/src/shell/action-row.tsx`,
   `styles/shell.css`, `styles/templates.css`, `templates/frame.tsx`, `docs/design/spec.md` §4.4,
   `docs/design/reference/src/action-row.html` + `fill.js`, `apps/web/src/dev/catalog/reference-blocks.tsx`,
   `packages/design/test/`). State `consent` in the spec's state list and size table; jsdom tests.
2. **Design: ObjectRow compact meta** (`packages/design/src/display/object-list.tsx`, its CSS, a
   jsdom test).
3. **Kernel: `placement`** (`extensions/execution-realm.ts` or `revision-review.ts`: one helper for
   the decision inputs used by `buildRevisionReview`, `RevisionReviews.confirm` and the review
   route; `permissions.schemas.ts` `PermissionReviewView.placement`; `permissions.service.ts`
   `review()` with `IsolationStatusReader.hostIsolation()`). Unit test of the modes; the review
   route's integration test asserts the field.
4. **Kernel: update acknowledgement** (`catalog/admin-catalog.schemas.ts` `CatalogUpdateBody`,
   `admin-catalog.controller.ts`, `catalog/plugin-upgrade.ts` preview `extension.review`, the
   pre-check, the post-install recheck and the approval inside `commit`, result `grant`;
   `extensions/permissions.service.ts` `reviewTarget` / `prepareApproval` / `approvePrepared`
   reusing `installed()`'s pieces and `approveIn`; `platform/ops/plugins.ops.ts` `omits` +
   handoff). Integration tests in `packages/kernel/test/catalog/` (refused on mismatch with nothing
   written, granted in the update's transaction, no grant without one); platform parity.

## Wave 2 (after wave 1)

5. **Web: types and view model** (`lib/permission-review.ts`: `placement`, `permissionReviewModel`;
   `lib/admin-catalog*.ts` preview/update types; unit tests in `apps/web/test/`).
6. **Web: confirm page** (`components/plugins/review/PermissionReview.tsx` as the four cards;
   `app/(app)/admin/plugins/extensions/[name]/permissions/view.tsx` with `consent` / `note` in the
   ActionRow; `app/(app)/admin/plugins/import/view.tsx` the same consent; `src/dev/catalog/permission-review.tsx`).
7. **Web: entry points** (`app/(app)/admin/plugins/pending/view.tsx`,
   `components/AdminExtensionPanels.tsx` / `components/plugins/PlatformExtensionTab.tsx`).
8. **Web: update dialog** (`components/PlatformUpdateDialog.tsx`).
9. **i18n** (`apps/web/messages/{zh,en}.json`, one pass after 6–8 to avoid conflicts).

## Wave 3

10. Route tests with the query-cache helpers (`renderRouteWithCache`, `renderRouteEmptyCache`) for
    the confirm page, the 待确认 links, the 扩展 tab callout and the update dialog; update the
    existing `admin-extensions.test.tsx` cases that read the old checkbox placement.
11. `pnpm verify --fast`, the changed tests, a changeset on `@capybara-hq/capybara` (kernel and web
    images). Visual baselines: trigger `visual-update` on the PR branch, never by hand.

## Review

The update acknowledgement (task 4) is a trust-boundary change: reviewed on its own (the grant
written only with a matching acknowledgement, only from a person's HTTP request, in the update's
transaction; the Platform operation unable to pass one).
