# Prompt Cache Write Pricing by TTL Implementation Plan

> **For agentic workers:** Use superpowers:executing-plans or superpowers:subagent-driven-development.

**Goal** — Estimate prompt-cache write costs using the reported lifetime and administrator rates.

**Architecture** — A JSONB price map shares validation across HTTP and Platform. Cost readers
preserve recorded breakdowns and aggregate classified writes by lifetime before pricing.

**Spec** — [Prompt cache write pricing by TTL](../specs/2026-11-29-cache-write-pricing-design.md)

## Model prices and cost

- [ ] Add red unit tests in `packages/kernel/test/evals/trajectory.test.ts` for priced and
  unpriced tiers, zero rates, generic and input fallbacks, and an invalid breakdown.
- [ ] Extend the existing HTTP tests in `packages/kernel/test/evals/prices.test.ts` for setting
  and clearing a map, omitted updates, and invalid keys or values. Extend the Platform test to
  round-trip tier rates.
- [ ] Add the price map in migration `0203_model_cache_write_pricing.sql` and
  `packages/kernel/src/db/kernel-schema.ts`. Update `packages/kernel/src/models/prices.ts`
  and the Platform operation description. Keep price reads and writes inside the existing services.

## Usage readers

- [ ] Add a test in `packages/kernel/test/admin/usage.test.ts` mixing two tiered events and a
  historical event for one model. Add an eval trajectory assertion for tier-specific costs.
- [ ] Keep each per-call breakdown in the trajectory and use PostgreSQL to aggregate classified
  usage for the admin overview and conversation totals. Preserve unattributed cache writes in the
  aggregate total. Preserve valid non-conversation breakdowns through `model_usage` reporting.
- [ ] Test and retain classified writes in new `evals/plan.ts` results. Price replay estimates
  from that optional breakdown in `evals/runs.service.ts`.
- [ ] Run the scoped usage and price tests, including the existing query-plan regression.

## Bilingual model price editor

- [ ] Extend `apps/web/test/models.test.tsx` to edit declared rates, leave a tier blank, and
  display the saved tier in the table in both locales.
- [ ] Add optional fields for declared and stored lifetimes to the existing inline editor. Add
  English and Chinese messages. Use the existing price input validation, mutation, and price list.
- [ ] Run changed tests and `pnpm verify --fast`. Review the diff before committing locally.
