# Retire public host catalog requests (P4 A) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Retire only the member-to-admin public host request flow in core #1556.

**Architecture:** Remove the catalog write and decision paths, their projections and web
actions together. Contract the table in one migration after old writers stop. Keep the
existing network policy and approval mechanisms.

**Tech Stack:** PostgreSQL, Kysely, NestJS, Fastify, Next.js, Vitest and pnpm.

**Spec:** [P4 addendum, section A and decision 1](../specs/2026-12-16-device-model-p4-cleanup-addendum.md)
at `a3445a769`. Independent review passed on `cc81e230d`. This revision incorporates
cutover and operation test clarifications. No implementation in this change.

## Global Constraints

**Maintainer ruling, 2026-12-16.** Delete pending and decided `network_allowlist`
requests. Preserve audit history, all other requests, private network access and
Browser. This resolves question 1 in the baseline. No read-only history for this kind.
Previously approved host settings remain in effect. The ruling does not authorize
removing existing grants, reversing settings or deleting audit details.

B/C's conservative migration is approved for separate planning and review by another
author. A neither depends on it nor changes policy defaults, config keys, publication,
per-device controls, D1 or provider behavior. Keep the current admin editor. If B/C
lands first, apply only A's remaining changes against the resulting settings surface.

Read AGENTS.md and the kernel API, migrations, config, device provider and web UI skills.
Use one implementation worktree and deliver the tasks together. Paths below abbreviate
`packages/kernel/src` as K, `packages/kernel/test` as T and `apps/web` as W.
Run tests from the repository root. Preserve org isolation, existing authorization,
atomic writes, audit records and both UI locales.

## Review Focus

1. A dismissed decision is still a request. Delete it without touching its audit or settings.
2. A stale approval cannot merge a host, even during cutover.
3. Non-plugin enable targets, followers and connector setup requests still work.
4. A stale settings link cannot prefill hosts. Admin editing remains available.
5. The similarly named tool approvals, private endpoints and Browser ports remain usable.

---

### Task 1: Remove catalog filing, decisions and projections

- [ ] In T/catalog/network-requests.http.test.ts replace positive filing cases with a
  real authenticated member POST to `/api/v1/orgs/:orgId/catalog-requests/network`
  using a formerly valid payload. Expect 404. With a missing valid UUID, exercise
  admin approve and reject at `catalog-requests/:id/decide` and requester dismissal
  at `catalog-requests/:id/dismiss`. Expect 404 `catalog.request_not_found`.
  Compare org settings, request rows and related audit events before and after.
  Check surviving enable and connector flows through admin and requester inboxes,
  including counts, dismissal and isolation from a second org.
- [ ] Extend T/platform/ops-inbox.test.ts with a nonempty `requests.list-mine`
  result for the requester. Assert the surviving ID and use
  `expect(row).not.toHaveProperty("network")` on each row. Null fails this check.
  `requests.pending` already returns compact rows without that field. Check its
  actual upgraded list and display names in combined acceptance below. Preserve
  roles and web handoffs.
- [ ] In T/invalidation/publishers.test.ts replace the
  retired filing fixture with a requestable enable target and rejection. Keep both
  rounds of requester/admin hints and bystander/other-org exclusions.
- [ ] Run the kernel tests below before editing production code. Expect the old POST
  to create a request and `requests.list-mine` to include `network`.
- [ ] In K/catalog/org-catalog.controller.ts and org-catalog.schemas.ts remove only
  the network POST, DTO, body schema and exclusive limits. In K/catalog/requests.service.ts
  remove network types, filing, quota and deduplication, the org-kind entry, nullable
  approval shortcut, `approveNetwork` host merge, network list filters and
  `networkFields`. Keep connector rejection and enable target revalidation, followers,
  token restrictions, shared audit and invalidation. Remove unused injections only.
  K/catalog/appearance.service.ts still uses OrgSettingsService, so keep the module
  import in catalog.module.ts and correct stale comments there and in K/orgs/settings.service.ts.
- [ ] Update K/db/kernel-schema.ts and K/inbox/inbox.service.ts. Keep shared `detail`.
  Remove the exact POST exclusion from K/platform/exclusions.ts. Filing was excluded,
  so no Platform operation ID is retired. In K/platform/ops/requests.ops.ts remove
  the host name fallback, network field and obsolete pending description. Preserve
  `requests.create`, `plugins.request-enable`, imports and generic decision handoffs.
- [ ] In K/tools/network-asks.ts remove the invitation to file from the conversation
  in singular and plural refusals. Keep the blocked hosts, responsible admin and
  actionable guidance. Update T/tools/network-asks.unit.test.ts accordingly.
  Preserve `ApprovalsService.requestNetwork`, pipeline calls and approval details.
  Remove the approval claim from K/config/schema.ts's `orgHosts` description if
  still present and run `pnpm gen:config-docs`. Keep config semantics unchanged.
- [ ] Run the following to green. Commit the kernel and operation changes locally.

```sh
pnpm exec vitest run packages/kernel/test/catalog/network-requests.http.test.ts \
  packages/kernel/test/catalog/requests.test.ts packages/kernel/test/catalog/enable-requests-decisions.test.ts \
  packages/kernel/test/inbox/inbox-items.test.ts packages/kernel/test/invalidation/publishers.test.ts \
  packages/kernel/test/platform/ops-inbox.test.ts packages/kernel/test/platform/handoff-view.test.ts \
  packages/kernel/test/tools/network-asks.unit.test.ts tools/checks/test/platform-parity.test.ts
pnpm check:platform-ops
pnpm check:config-docs
```

### Task 2: Remove web actions and stale entry points

- [ ] Rewrite W/test/network-facts.test.tsx for a member and an admin. Keep blocked
  facts, owner filtering and the platform-off explanation. Assert no member dialog,
  submission or host-bearing URL. An available admin settings link goes directly to
  `/settings/sandbox`. In W/test/settings-sandbox.test.tsx load repeated and
  comma-separated `allowHost` values. Expect no draft additions, dirty state or
  automatic write. Verify an authorized manual edit still saves and a member cannot edit.
- [ ] Replace retired request fixtures in W/test/inbox.test.tsx with mixed surviving
  pending and decided entries. Verify correct counts, detail, actions and no phantom
  selection after refresh. Run the web tests below. Expect the old action or prefill
  to fail the new assertions.
- [ ] In W/src/components/conversation/NetworkFacts.tsx remove `AskAdminDialog`
  and its mutation. In W/src/app/(app)/settings/sandbox/{page,view}.tsx remove
  parameter parsing and prefill state. Remove only the prefill helper and limit from
  W/src/lib/network-hosts.ts. Keep validation and automation grant parsing.
- [ ] Remove request types, discriminator and POST helper in W/src/lib/catalog.ts.
  Remove both request detail branches, labels, actions and request-specific links
  from W/src/app/(app)/inbox/view.tsx. Retain unrelated network permission displays,
  model setup, approval cards and audit labels. Prune only unused keys in
  W/messages/{en,zh}.json. Use existing design components and queries.
- [ ] Run to green and commit the web changes locally.

```sh
pnpm exec vitest run apps/web/test/network-facts.test.tsx apps/web/test/settings-sandbox.test.tsx \
  apps/web/test/inbox.test.tsx apps/web/test/org-network-allowances.test.tsx apps/web/test/approval-card.test.tsx
pnpm check:web-ui
pnpm check:i18n
```

### Task 3: Contract only the retired kind

- [ ] At implementation time inspect the latest migration sequence on the actual base.
  Use the next unused number for K/migrations/`NNNN_retire_network_requests.sql`.
  Recheck before merge and renumber only this unpublished file and its test reference
  if needed. No reservation, empty migration or edits to applied files.
- [ ] Add T/catalog/retire-network-requests-migration.test.ts following
  T/catalog/enable-targets-migration.test.ts. Migrate to the preceding file. Seed two
  orgs with pending, approved and rejected network rows including a dismissed decision.
  Include access, import, connector_setup, plugin and non-plugin enable requests,
  follower details, cancelled enable history and unrelated rows with host-like data.
  Include corresponding `audit_events` for `catalog.requested`, `catalog.request_decided`
  and `org.settings_updated`, unrelated audit events and an already approved host.
- [ ] Snapshot ordered complete audit rows, surviving requests and org settings.
  Assert zero retired rows across both orgs and deep equality of all snapshots after
  migration and after executing its SQL again. Check fresh install too. Before adding
  SQL, run the fixture against the preceding schema and observe retained rows.
- [ ] Before running the migrator, close the old filing POST and org decision POST
  on every replica, including direct callers. Stop old writers and prevent automatic
  restart, rescheduling or rollback from restoring them. Let in-flight filing and
  decision transactions commit or roll back. Verify no old writer or transaction
  remains before taking the comparison snapshot. An approval already committed
  before this boundary keeps its settings and audit. The table lock alone cannot
  prevent a late approval from merging hosts before migration.
- [ ] In the migrator's transaction run `SET LOCAL lock_timeout = '5s'` followed by
  `LOCK TABLE catalog_requests IN ACCESS EXCLUSIVE MODE` before deletion. Hold
  through validation and commit. Use the migration owner's deployment scope.
  No runtime RLS bypass.
  Delete exactly `DELETE FROM catalog_requests WHERE kind = 'network_allowlist'`
  with no status, dismissal, age or org restriction. Recreate both validated checks
  with `DROP CONSTRAINT IF EXISTS` and reasoned destructive exemptions per skill.
  - `catalog_requests_kind_check` from 0115 admits only `access`, `import`, `enable`
    and `connector_setup`.
  - Copy `catalog_requests_target_check` from **0233**. Delete the network branch
    and its name in the fallback exclusion list. Preserve every enable target kind,
    plugin ID comparison, import, connector and item predicates verbatim otherwise.
  - Leave detail and pending-key checks, indexes, forced RLS, grants, settings,
    inbox infrastructure and audit storage intact. No synthetic decision or notification.
- [ ] Inspect both definitions independently via `pg_get_constraintdef` and validation
  flags. Confirm a network insert fails, as do invalid surviving targets (missing
  import entry, mismatched plugin ID, missing connector agent). Verify pending target
  uniqueness and valid non-plugin enable inserts. A forced failure inside the migration
  transaction must roll back deletion and both checks. Keep historical 0115 tests intact.
- [ ] Test contention with a second connection holding a conflicting table lock.
  Expect lock timeout (55P03), unchanged rows, checks and migration journal.
  Keep old writers fenced on failure. Release the blocker, confirm the drain and
  rerun the migration. Reopen traffic only on the updated replicas after verification.
- [ ] In both the implementation PR and package changeset state the cutover order,
  automatic restart restriction, timeout recovery and verification below. Include
  how to verify writer drain, zero retired rows, both validated checks, unchanged
  audit and settings, and stale route behavior. Record actual test results in the PR.
  Run the following and commit migration, tests and changeset together.

```sh
pnpm exec vitest run packages/kernel/test/catalog/retire-network-requests-migration.test.ts \
  packages/kernel/test/catalog/enable-targets-migration.test.ts packages/kernel/test/migrations/0115.test.ts \
  packages/kernel/test/orgs/network-allowances.test.ts packages/kernel/test/tools/network-approvals.test.ts \
  packages/kernel/test/sandbox/loopback-grants.test.ts packages/kernel/test/device-access/loopback-grants.dual.test.ts
pnpm check:migrations
pnpm check:org-filter
pnpm verify --fast
```

## Combined acceptance

Run the updated app against the same migrated database before reopening traffic.
As an org admin call the real `requests.pending` operation, following `next` to null.
Compare total and ordered IDs, kinds and names to the surviving pending fixture.
Use distinct creation times and names. A plugin enable shows its item name, connector
setup shows the agent name and a target without item, entry or agent falls back to
`enable`. Exclude deleted hosts, decided rows and other orgs. As the requester check
`requests.list-mine` for surviving IDs and absence of the `network` property.

Repeat Task 1 with actual deleted IDs. Neither admin pending nor requester
history, inbox counts or Platform lists may expose them. Verify that rejected stale
actions leave the previously approved host and historical audits unchanged. Confirm
other requests still file and resolve, private allowances still work and Browser
still requires its conversation's exact live port. No B/C or release work in A.
