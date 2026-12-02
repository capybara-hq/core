# Operations Baseline Implementation Plan

> **For agentic workers:** Use superpowers:subagent-driven-development or
> superpowers:executing-plans after maintainer approval. If using subagents across these PRs,
> plan disjoint waves under wave-planned-subagent-development.

**Goal.** Make recorded cost stable, enforce model and run limits across replicas, bound retained
data, and give operators metrics and default API admission.

**Design.** [Operations baseline](../specs/2026-12-02-operations-baseline-design.md).
This is the proposed order. The current draft contains design and plan only.

## PR order and rollout

1. **Price snapshots.** Standalone and first. Ship its snapshot columns, migration, readers and
   reporting UI together. Confirm every reporting replica is on snapshot readers before relying
   on stable deployment-wide reports.
2. **Model budgets and member concurrency.** Depends on PR 1. Roll workers and model-serving
   replicas with the shared checks in shadow. Activate the month ledger at the next UTC boundary
   and the other limits at the gates in the design.
3. **Conversation and audit retention.** Depends on PR 2 for balances independent of content.
   Ship discovery and schema before activating hard deletion. Can merge on either side of #1195
   phase 4b. Exercise both shapes and real enforcement before enabling deletion.
4. **Org purge and account erasure.** Depends on PR 3's deletion services and completion state.
   Ship behind destructive-worker gates. Enable only after old API and worker versions drain
   and verified storage and lifecycle cleanup is active.
5. **OTel metrics and API throttling.** Implementation can run after PR 1 in parallel with
   retention work. Integrate with the provider-attempt boundary in PR 2 before opening this PR
   for final review. Roll authenticated and public API roles together, then verify the collector.

Open each implementation PR as a draft linked to an implementation issue. Fetch `origin/main`
before each new worktree and before verification. As of the design baseline, main ends at
`0212_org_security_policy.sql`. Assign each new migration the next free number at merge time.
Do not reserve numbers for this plan. Keep applied migrations immutable.

## PR 1. Price snapshots

- [ ] Add a migration fixture seeded through the pre-change schema. Cover historic chat and
  auxiliary usage events, classified and unclassified cache writes, embedding, image,
  unpriced/zero rates, missing model fields and malformed safe-token shapes. Assert original
  event payload and sequence, usage identities and report state survive. Assert historical
  rows have the explicit unknown snapshot. Prove the test fails with the pre-change schema.
- [ ] Expand `packages/kernel/src/migrations/` and `db/kernel-schema.ts` with the two snapshot
  columns. Add a shared insert-time pricing function used by table-specific triggers. Test
  old writers that omit the new column both before and after edits to model prices or currency,
  and retries/replay imports that carry recorded snapshots. Cover replay seeds excluded
  from billing without losing their trajectory detail. Keep SQL independent of
  `conversation_events.org_id`. Check triggers as the runtime role under dark and enforcing
  policies. Measure a production-shaped migration for locks, WAL and model write overhead.
- [ ] Add the snapshot projection and cost grouping beside `models/prices.ts`. Update
  `admin/usage.service.ts`, `evals/trajectory.service.ts`, `evals/trajectory.ts`, and the
  admin/trajectory views and API types. Test cost persistence after price change/delete,
  rounding, fallback and TTL pricing, both usage sources, currency splits, and partial coverage.
  Inspect `evals/runs.service.ts` and `evals/sets.service.ts` for quote-only consumers and verify
  that replay imports copy recorded metadata without recomputing it. Preserve queued and
  pending `usage.report` deliveries from the old build.
- [ ] Amend the read-time-pricing sections of
  `2026-10-17-capybara-architecture-design.md`,
  `2026-11-11-admin-overview-design.md` and the trajectory guide in this PR.
  Review `2026-11-29-cache-write-pricing-design.md` for any incompatible historical pricing
  wording. Update `AGENTS.md` and the related skills for the new invariant. Verify that
  price changes leave a previously recorded report unchanged on two upgraded readers.

## PR 2. Budgets, finite defaults and member concurrency

- [ ] Name and validate platform/default, org and member policy fields in
  `config/schema.ts`, `identity/settings.ts`,
  `orgs/settings.service.ts` and the member settings surface. Reuse org authorization and
  the super-admin recheck for edits. Add en/zh errors, effective-limit readbacks and override
  controls using the existing settings and member templates. Match any added routes with shared
  schema Platform operations and verify the parity test. Regenerate configuration docs.
- [ ] Add balance and reservation migrations with dark org policies and indexes for
  admission, expiry and reconciliation. Test deterministic attempt IDs, atomic org/member/root
  checks, period rollover, changed limits, unknown prices, zero prices, exact arithmetic,
  duplicate/stale settlement, provider overage and month-end settlement. Show two replicas
  cannot both spend the same remaining balance. A content purge must leave current-period
  settled and reserved amounts intact. A failing settlement must leave a durable reservation.
- [ ] Wire admission and settlement into `runtime/providers.ts` at the actual billed call,
  with trusted attribution from `runtime/model-call.ts`, `models/purposes.ts`,
  `models/embeddings.ts`, `models/images.ts` and auxiliary callers. Add a coverage fixture that
  asserts one reservation per physical live attempt and none for recorded replay. Include
  retry/fallback attempts, policy denial, extension images, partial embeddings, suggestions,
  titles, tool fetch, compaction, eval judge and live step replay. Cover timeout/abort and
  process loss between booking, dispatch and settlement. Test recovery from an unfinalized
  usage receipt and duplicate linkage. Test ordinary calls under the default limit, including
  media and providers without an optional output knob. Keep the logical report job payloads
  usable from old replicas. Verify new pricing metadata and budget admission create no replay
  drift. Run the zero-drift fixture tests both before and after request-path changes.
- [ ] Set the default step/root token limits and integrate budget denial into the terminal
  step handling in `runtime/run-worker.ts` and the loop. Verify wrap-up admission and child
  attribution to the root, resume, and archive-safe accounting. Amend the conflicting limits
  and quota sections in `2026-10-26-subagents-design.md` and the runtime architecture spec.
- [ ] Extend run leases in `runtime/quota.ts` and admission in `runtime/run-worker.ts`. Test
  old payload attribution through the persisted run, mixed old/new leases while the member
  cap is off, two accounts competing across replicas, expiry/re-acquisition, stale release
  and renewal, org capacity, saturated-member deferral and parent suspension/resumption
  with a one-slot member and org quota. Preserve the separate eval quota.
  Verify all issuers are upgraded before activating the member and budget gates.

## PR 3. Conversation and audit retention

- [ ] Add org retention policy and confirmation to `orgs/settings.service.ts` and its
  settings view. Register any new operations and stable error codes. Define worker phase and
  progress records, their dark policies and the eligible-root/audit indexes. Seed existing
  deletions, stale candidates and active/waiting runs in tests.
- [ ] Extract the common tombstone and admission operations from
  `conversations/conversations.service.ts`. Wire transactionally owed work through
  `infra/outbox/registry.ts` and the existing maintenance processor and worker module.
  Keep job payloads ID-only. Test that activity racing eligibility, a preexisting tombstone,
  an unsettled device notice and a nonterminal run all follow the design. Link the product
  hold to the browser close-tabs spec without changing the device-service restore rule.
- [ ] Implement bounded tree, event and audit removal under tenant scope. Add FK and
  non-FK dependency fixtures for approvals, shares, attachments, reusable files and
  pending usage delivery. Include retention of preactivation model usage and metered
  receipts according to the coverage rules. Test before event ownership expansion, during mixed-row backfill,
  and with final RLS enforced. Compare explain/lock measurements for deleting a long
  conversation without blocking unrelated work. Test replayed jobs, crash after a completed
  batch and replica contention. Verify resulting usage coverage and preserved budget totals.

## PR 4. Org purge and account erasure

- [ ] Record a reviewed table-by-table and external-resource deletion map in this PR.
  Derive the inventory from `pg_catalog`, actual schema and ownership code. Make each
  disposition explicit (delete, transfer, redact, or wait for verified cleanup). Use a
  fixture with live rows for every blocking dependency and representative text/JSON
  structured references. Fail before dropping the parent on an undecided dependency.
- [ ] Wire org purge at `orgs/orgs.service.ts` and account erasure in the existing
  `identity/accounts.ts` and admin accounts surface. Add tenant-scoped progress, sensitive
  routes and schema-derived Platform operations with human confirmation handoffs. Cover
  final-admin/owner guards, no reactivation, disabled credentials, platform/tenant auth,
  idempotent requests and visible external cleanup blockers.
- [ ] Stage bounded cleanup with `storage/purge.ts`, `files/blob-sweep.job.ts`, and the
  existing device and extension lifecycle paths. Give fenced deleted orgs an explicit scoped
  blob-sweep entry and cover its sequencing with the legacy prefix purge. Test object store removal failure,
  partial erasure, shared-blob safety, ownership transfer, stale writers, retry after
  restart and late old outbox/BullMQ jobs. Exercise two replicas with independent tenants.
  Keep nonterminal job and cleanup evidence visible. Audit explicit disposition of
  failed usage/lifecycle obligations.
- [ ] Validate gates by running mixed replicas with destructive work off, then only new
  replicas with it on. Provide normal operator docs for the retention, request status and
  failure handling. Amend any soft-delete-only assumptions in the conversation, org
  deletion/outbox and file specs as each behavior ships.

## PR 5. Metrics and HTTP throttling

- [ ] Add kernel meter instrumentation at persisted run transitions, common model dispatch,
  queue/outbox sampling and throttler storage. Wire OTLP metrics during the existing
  `apps/capybara/src/tracing.ts` SDK bootstrap independent of trace enablement. Verify
  names, units, bounded labels, shutdown and disabled export with an in-memory reader.
  Test deferred/dead/empty outbox rows, Redis/PG sample failures and duplicate worker
  sampling. Document the fresh maximum across replicas for common gauges.
- [ ] Integrate the default policy with `infra/throttler` and the authenticated API guard
  order in `http/api.module.ts` and `identity/auth.guard.ts`. Test account sharing
  between session/PAT, independent service token quotas, anonymous public IPs/trusted
  proxies, raw route boundaries, handshake counting, existing credential restrictions and
  Redis outage. Prove the same principal is limited across two replicas and two different
  routes. Assert 429, `Retry-After`, egress-safe logs and localized presentation.
- [ ] Update the throttler section of the Nest kernel spec and the deployment observability
  instructions. Verify OTLP export and reception against a configured collector.

## Verification and publication for each implementation PR

- [ ] Write the specific regression cases first and confirm the expected red before changing
  the behavior. Add new unit/container files to their checked-in lists. Use condition-based
  synchronization and named seams for faults. For any new checker, prove a violating fixture
  goes red and document its CI scope in `tools/checks/README.md`. Shrink org-scope exceptions.
- [ ] Run `pnpm verify --fast` and
  `pnpm exec vitest run <changed test files>` from the worktree root. Include the parity,
  replay, migration and dual-replica tests named above for the affected PR. Run production-like
  activation tests before enabling any gate. Document failing output, missing live dependencies
  and verification still owed. Fix the cause of a flaky test.
- [ ] Update any contradicted spec and applicable `AGENTS.md` rule in the behavior PR.
  Include each changed published package's changeset and regenerate SDK reports for any
  public contract change. Commit with Conventional Commits, open as draft and record
  what changed and what could not be verified. A maintainer handles merge.
