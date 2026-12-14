# Extension usage implementation plan

Issue #1519, [Wave 4.2, task 4.2d](2026-12-04-extension-permission-model.md).
Implement the [approved design](../specs/2026-12-13-extension-usage-design.md)
using the counters from [isolation capacity §7](../specs/2026-12-04-isolation-capacity-design.md).
Deliver a read-only view of recorded workload for one organization. Defer saturation.

## Sequence and ownership

| Step | Owner | Inputs and output | Review |
| --- | --- | --- | --- |
| 1 | Kernel | Existing usage reader → bounded hourly group page | Check grouping and numeric fidelity before exposing the result |
| 2 | Kernel | Step 1 → super-admin GET and conversation-scoped Platform operation | Separate high-risk cross-organization review before web integration |
| 3 | Web | Reviewed response → independent admin page and navigation | Normal UI review against all three approved layouts |
| 4 | Integration | Steps 1–3 → verification evidence and changesets | Whole-diff review including both authorization paths |

Paths below are relative to the repository root. Keep changes in the task worktree.
4.2a owns the unit and container test lists, SDK report, model-provider RPC, model fixture
and planned rule edits. Coordinate any required list entry with that owner. 4.2b owns
channel and identity adapters, upgrade transport and the channel fixture. Leave RPC peers,
host, lanes, broker, metrics, network metering and counter writers unchanged. Limit changes
in isolated usage code to the reader and its tests. Seeded read tests depend on neither
codec train. Do not infer production coverage from fixture activity.

## 1. Page complete hourly groups

- [ ] Start in `packages/kernel/test/extensions/isolated-usage.test.ts`. Preserve existing
  additive flush, retry, shutdown, migration and RLS cases. Seed two organizations with
  matching plugin names and hour starts, several plugins in one hour and multiple
  counter families per plugin. Use explicit batches and fixed UTC instants.
- [ ] In `packages/kernel/src/extensions/isolated/usage.ts` extract the row fold used by
  `readExtensionUsage`. Keep its existing ordering and filter behavior. Add a paged
  reader requiring orgId, from, to, page and size. Reuse the database's existing keys
  and index from `0238_extension_usage.sql`. Leave schema and erasure rules untouched.
- [ ] Restrict every query to the selected organization and half-open time range.
  Count distinct (hour, plugin) groups and page those keys in SQL by descending hour,
  ascending plugin. Join all counters for the selected keys including org_id in the
  match. Keep count and items in a single statement or read-only repeatable-read
  snapshot. Return the correct total even for an empty page. Never limit raw counter
  rows before folding or materialize the entire window in application memory.
- [ ] Assert that a group at the page boundary retains all families, entries at from
  are included and entries at to excluded. Check 2,500 ms becomes 2.5 seconds, busy
  time above 3,600 seconds remains valid, and both network directions survive. Cover
  network-only groups, absent hours, absent scalar defaults, deterministic own keys
  for callback families and rejection of amounts beyond safe integer precision.

## 2. Enforce the two entry points

Under `packages/kernel/src`, implement the following together.

- [ ] Export strict `ExtensionUsageQuery` in `admin/overview.schemas.ts`. Reuse
  `AdminOrgParams.shape.orgId` and the table paging constraints. Require one bounded
  UTC hour end `to`, page ≥ 1 and size 20, 50 or 100. Validate before query execution,
  including the current UTC boundary and safe offsets. Register the exact GET in
  `OVERVIEW_ROUTES`, already consumed by `platform/route-schemas.ts`.
- [ ] Add `GET /api/v1/admin/overview/extension-usage` to the existing `@SuperAdmin()`
  controller in `admin/overview.controller.ts`. Use `createZodDto` and `@ZQuery`.
  The HTTP guard authorizes the caller at platform scope. Explicitly narrow the
  authorized HTTP entry to the selected org with `withOrgScope` outside any inherited
  transaction before opening the read connection. Never select the first available
  org or reuse an ambient org when the field is absent.
- [ ] Add injectable `admin/extension-usage.service.ts`, provide and export it in
  `admin/admin.module.ts`, and use explicit `@Inject` for KernelDb and consumers.
  Preserve caller scope. Check that the org exists and is undeleted in the scoped
  read. Derive from by subtracting 24 hours from to. Use a transaction-local timeout
  and controlled unavailable error following `admin/usage.service.ts`. A failed
  read must remain distinguishable from an empty result.
- [ ] Return the design's page envelope with ISO UTC times and the existing hourly
  row fields. Return only supported counters. Keep reads independent of the live
  extension registry, readiness checks and `UsageCountersService`.
- [ ] In `platform/ops/admin.ops.ts` register `admin.extension-usage` with the exact
  GET mirror, English description and example, `authz: { superAdmin: true }` and
  `confirm: "read"`. Follow `admin.usage-counters` with
  `ExtensionUsageQuery.omit({ orgId: true }).strict()`. Pass only `ctx.orgId`
  to the service, preserving conversation scope and private-agent and policy gates.
  No exclusion, parity waiver or deployment-wide bypass.

### Authorization review gate

- [ ] Add `packages/kernel/test/admin/extension-usage.http.test.ts` following
  `usage-counters.http.test.ts`, one app per file. Extend the guard matrix in
  `packages/kernel/test/admin/admin.http.test.ts`. Verify 401 without login, 403 for
  service tokens and non-super-admin owners, admins and members, 400 for missing,
  duplicate, unexpected, misaligned, future and invalid paging inputs, 404 for deleted
  or unknown orgs, 200 for no records and a controlled error on timeout.
- [ ] Prove a super admin without membership can explicitly read B while active in A.
  Verify B alone contributes to totals and rows under enforced RLS and with enforcement
  off. Exercise concurrent A and B reads without fixed sleeps or per-test timeouts.
- [ ] In `packages/kernel/test/platform/ops-admin.test.ts` exercise the registered
  operation. Compare the allowed private-agent result in A to HTTP for A. Reject
  injected A or B, shared agents, denied policy and non-super-admin callers. Check
  route and input parity in `tools/checks/test/platform-parity.test.ts`.
- [ ] Review the guard, connection acquisition, organization predicates, totals,
  operation schema and service call together. Require an independent high-risk review
  focused on tenant isolation before consuming this contract.

## 3. Build the approved admin page

Under `apps/web/src`, follow the records list and paging patterns in the admin audit
page and the organization selector in `app/(app)/admin/usage/CounterSection.tsx`.

- [ ] Add thin server `app/(app)/admin/capacity/page.tsx` and client `view.tsx`.
  Register Extension usage (扩展用量) adjacent to Usage in `components/admin-nav.ts`
  and add the first-level path in `components/shell/path.ts`. Supply English and
  Chinese labels, units, measurement note, states and errors in `apps/web/messages`.
- [ ] Gate the view with `useAdmin()` before mounting protected query hooks. Render
  pending or NoAccess as appropriate. In `lib/query/routes.ts` prefetch nothing for
  unauthorized users. For super admins use `adminOrgsQuery` and fetch rows only
  with a valid explicit selection and resolved time window.
- [ ] Add `lib/extension-usage.ts`, `lib/query/extension-usage.ts` and deployment
  keys in `lib/query/keys.ts`. Provide signal-aware HTTP and `defineQuery` keyed by
  orgId, to, page and size. Adapt the exact grouped total to the web paging contract
  with `totalCapped: false`. Use `lib/paged-url.ts` and `lib/query/paged.ts`.
  Isolate previous-page data by organization and window, including compact pages.
- [ ] Resolve the default UTC boundary once and persist it in the URL before fetching.
  Use identical normalized arguments on prefetch and client. Move by 24 hours,
  disable future navigation, reset page on selection or window change and preserve
  browser history. Refresh the current selection. Show loading, choose-org, empty
  window and retry states. Never synthesize missing hours or a saturation percentage.
- [ ] Use ListPage and DataTable paging. Expanded shows the full sidebar and byte
  columns where space permits. Medium uses the rail and wrapping controls. Compact
  uses the floating back control, visible selection, filter sheet and grouped rows
  with continuous paging. Expose all fields and callback families in accessible row
  detail. Keep adaptations in design components. No page styles or width checks.
- [ ] Add `apps/web/test/admin-capacity-page.test.tsx`. Extend `query-gates.test.tsx`,
  `query-routes.test.ts`, `page-path.test.ts` and `nav.test.tsx` under `apps/web/test`.
  Verify no unauthorized navigation, prefetch or fetch, no report before selection,
  and no late A data after selecting B. Cover UTC rollover across dates, local zone
  independence, back navigation, page reset, retry, family detail, keyboard dismissal
  and both locales. Review 390, 768 and 1440 px against the approved layouts, including
  compact and nested-box guards. Only the visual-update workflow renders baselines.

## 4. Verification and handoff

Run the checks below during implementation from the repository root. Record the actual
results and outstanding findings for review.

- [ ] Run `pnpm exec vitest run <paths>` for the kernel, parity and web files named
  above and `apps/web/test/admin-usage-page.test.tsx` for regression coverage.
- [ ] Run `pnpm check:org-filter`, `pnpm check:kernel-conventions`,
  `pnpm check:platform-ops`, `pnpm check:web-ui` and `pnpm check:i18n`.
- [ ] Include implementation changesets for kernel and web. Run `pnpm verify --fast`
  at integration and review the complete diff against the design. Confirm there are
  no writer, migration, SDK, live provider or unrelated wave changes.
