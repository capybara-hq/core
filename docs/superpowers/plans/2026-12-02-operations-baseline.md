# Operations Baseline Implementation Plan

> **For agentic workers:** Use superpowers:subagent-driven-development or
> superpowers:executing-plans after maintainer approval. If using subagents across these PRs,
> plan disjoint waves under wave-planned-subagent-development.

**Goal.** Make recorded cost stable, support opt-in budgets, member concurrency and retention,
and add purge, erasure, metrics and default API throttling.

**Design.** [Operations baseline](../specs/2026-12-02-operations-baseline-design.md).
This is the proposed order. The current draft contains design and plan only.

## PR order and rollout

1. **Price snapshots.** Standalone and first. Ship the nullable column, write-side snapshot,
   readers and reporting UI together. Drain old public API traffic and conversation streams
   before starting snapshot writers. Old workers can continue writing usage without snapshots.
2. **Opt-in budgets and optional member concurrency.** Depends on PR 1. Roll the usage counters
   and admission logic with both settings off by default. Configure a budget after every
   model-serving replica has upgraded, and a member cap after old workers and their leases
   have drained.
3. **Retention settings and purge machinery.** Depends on PR 2 for usage counters independent
   of content. Ship off-by-default age-based retention and the shared purge processor with
   explicit conversation deletion. Can merge on either side of #1195 phase 4b. Exercise both
   schemas and real enforcement before enabling destructive work.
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

- [ ] Add a migration containing only the nullable snapshot column on `model_usage`.
  Seed the pre-change schema with chat and auxiliary usage events, classified/unclassified
  cache writes, embedding, image, missing model fields and malformed safe-token shapes.
  Assert the migration preserves existing event payloads, sequences, usage identities and
  report state, and leaves existing snapshots absent. Verify upgraded readers classify
  these records as `historical_unknown`.
- [ ] Add the optional `usage` payload field `priceSnapshot`. Capture the price and currency
  in both application usage-write paths, including `conversations/event-log.ts`,
  `models/embeddings.ts` and `models/images.ts`. Test new writes with zero or missing rates.
  Verify the older shape can still be written during overlap and reads
  as historical unknown with no later price lookup. Check idempotent writes, replay imports
  carrying a snapshot. Verify billing excludes copied eval usage by run ownership, including
  seeds copied by older replicas, while trajectory details keep the original snapshot.
  Keep both writes independent of `conversation_events.org_id` and exercise tenant scope.
- [ ] Add the snapshot projection and cost grouping beside `models/prices.ts`. Update
  `admin/usage.service.ts`, `evals/trajectory.service.ts`, `evals/trajectory.ts`, and the
  admin/trajectory views and API types. Test cost persistence after price change/delete,
  exact decimal rates, rounding only in the views, fallback and TTL pricing, both usage sources,
  currency splits, and separate unpriced and historical-unknown token counts.
  Inspect `evals/runs.service.ts` and `evals/sets.service.ts` for quote-only consumers and verify
  that replay imports copy recorded metadata without recomputing it. Preserve queued and
  pending `usage.report` deliveries from the old build.
- [ ] Amend the read-time-pricing sections of
  `2026-10-17-capybara-architecture-design.md`,
  `2026-11-11-admin-overview-design.md` and the trajectory guide in this PR.
  Review `2026-11-29-cache-write-pricing-design.md` for any incompatible historical pricing
  wording. Update `AGENTS.md` and the related skills for the new invariant. Verify that
  price changes leave a previously recorded report unchanged on two upgraded readers.

## PR 2. Opt-in budgets and optional member concurrency

- [ ] Add opt-in platform defaults and ceilings, org monthly token and spend budgets,
  and member limits in `config/schema.ts`, `identity/settings.ts`,
  `orgs/settings.service.ts` and the member settings surface. Reuse org authorization and
  super-admin rechecks. Show effective policy and counter coverage in existing design
  templates. Add en/zh errors, shared-schema Platform operations for new routes, and parity
  coverage. Regenerate config docs and align stale default values in the sub-agents spec
  with the existing zero run defaults.
- [ ] Add monthly org/member counter tables with dark org policies. Use 16 org shards per
  pricing bucket, keep member rows keyed by account, and sum org shards on reads. Update the
  counters in the existing usage-write transactions for fresh live usage. Cover concurrent
  appends to distinct org shards, write rollback,
  duplicate event writes, copied replay seeds, trusted member attribution, unknown and
  zero prices, independent currency buckets, UTC rollover and partial coverage during
  a mixed-version rollout. Show that conversation purge leaves settled totals intact.
- [ ] Check settled totals at the common live model entry in `runtime/providers.ts`. Cache
  settings across replicas and evict after budget writes commit. Cover the warmed unconfigured path, independently configured token and spend limits, org and member
  rejection, actionable localized errors, failure to read totals and currency mismatch with
  same-period correction. Test two replicas admitting calls below the threshold, then refusing
  the next call once committed usage reaches it. Include retries, fallbacks, policy denial,
  embedding batches, images and auxiliary chat calls. Test recorded and live eval replay
  separately. Keep the existing loop and per-run defaults. Run the zero-drift fixture tests
  before and after request-path changes.
- [ ] Add the optional member cap in `runtime/quota.ts` and `runtime/run-worker.ts`. Verify
  the existing org-only path with the setting off, compatible old lease keys, and atomic
  org/member acquisition across two replicas with it on. Cover old payload attribution,
  two competing accounts, expiry/reacquisition, stale release and renewal, saturated-member
  deferral and parent suspension/resumption with a one-slot cap. Preserve the separate eval
  quota and amend the affected runtime quota spec. Verify both settings can take effect after
  rollout under the conditions in the design.

## PR 3. Retention settings and purge machinery

- [ ] Add opt-in platform and org conversation, audit and standalone usage detail retention
  to the settings services and views. Cover inheritance, shortening confirmation and sweeps
  with no effective policy. Register new operations and stable error codes. Define worker
  progress records, their dark policies and retention indexes. Seed existing
  deletions, stale candidates and active/waiting runs in tests.
- [ ] Extract the common tombstone and admission operations from
  `conversations/conversations.service.ts`. Wire transactionally owed work through
  `infra/outbox/registry.ts` and the existing maintenance processor and worker module.
  Keep job payloads ID-only. Test that activity racing eligibility, a preexisting tombstone,
  an unsettled device notice and a nonterminal run all follow the design. Verify explicit
  deletion still owes purge when age-based policies are off. Link the product
  hold to the browser close-tabs spec without changing the device-service restore rule.
- [ ] Implement bounded tree, event, audit and standalone usage detail removal under tenant scope.
  Add FK and non-FK dependency fixtures for approvals, shares, attachments, reusable
  files and pending usage delivery. Test before event ownership expansion, during mixed-row backfill,
  and with final RLS enforced. Compare explain/lock measurements for deleting a long
  conversation without blocking unrelated work. Test replayed jobs, crash after a completed
  batch and replica contention. Verify resulting usage coverage and preserved budget totals.

## PR 4. Org purge and account erasure

- [ ] Record the reviewed [table-by-table and external-resource deletion map](2026-12-03-erasure-deletion-map.md) in this PR.
  Derive the inventory from `pg_catalog`, actual schema and ownership code. Make each
  disposition explicit (delete, transfer, redact, or wait for verified cleanup). Use a
  fixture with live rows for every blocking dependency and representative text/JSON
  structured references. Fail before dropping the parent on an undecided dependency.
- [ ] Wire org purge at `orgs/orgs.service.ts` and account erasure in the existing
  `identity/accounts.ts` and admin accounts surface. Add tenant-scoped progress, sensitive
  routes and schema-derived Platform operations with human confirmation handoffs. Cover
  final-admin/owner guards, no reactivation, disabled credentials, platform/tenant auth,
  idempotent requests and visible external cleanup blockers. Let a super admin in a human
  session record evidence for the exact current blocker from its receipt. Audit the action
  and owe a new generation in the same transaction. Verify that account erasure removes member
  counters and preserves settled totals for surviving orgs. Test that a mention in another
  person’s append-only conversation is reported in the receipt and does not block finalization.
- [ ] Stage bounded cleanup with `storage/purge.ts`, `files/blob-sweep.job.ts`, and the
  existing device and extension lifecycle paths. Give fenced deleted orgs an explicit scoped
  blob-sweep entry and cover its sequencing with the legacy prefix purge. Test object store removal
  failure, partial erasure, shared-blob safety, ownership transfer, stale writers, retry after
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
