# Org Security Ceilings Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Enforce org tool policy and allowed profiles uniformly and carry an enforceable project-reach ceiling to devices.

**Architecture:** Store the org policy once and resolve it in the live tool and permission admission paths. Reuse permission authority publication for profile and project-reach changes, and bind the effective reach to the device's authenticated operation scope.

**Tech Stack:** TypeScript, NestJS, Kysely, PostgreSQL, BullMQ, Next.js, TanStack Query, Vitest and the Capybara device protocol.

**Spec:** [Org security ceilings](../specs/2026-12-01-org-security-ceilings-design.md).

## Global Constraints

- Await maintainer approval before writing any implementation. Verify [#1190](https://github.com/capybara-hq/core/pull/1190) remains part of the implementation baseline. Track work in [#1192](https://github.com/capybara-hq/core/issues/1192).
- One narrowing SQL copy at the next free migration number. Keep the old settings for old replicas through expansion and drop them in the next release. The new code reads only the new tables.
- Tool policy values are `allow | ask | deny`. Org asks are once-only human approval. Saved grants and profiles cannot satisfy them.
- Require `request-approval` in each platform/org profile subset. An org can narrow the platform ceiling. Reach is ordered `workspace < paths < machine`.
- Keep old job and outbox inputs usable. Negotiate reach via the existing dial-in hello feature list.
- Scope org queries, transact security writes, and put owed work on the outbox in the writer transaction.
- Use en/zh i18n and shared Platform route schemas. Keep the SDK API report, changesets and contradicted specs current.

## Review Focus

- No profile, grant, alternate key, persisted decision or stale map makes an org ask or deny weaker.
- A malformed stored automation group or deny list aborts expansion with all affected org IDs and leaves old enforcement intact.
- Role escalation, child dispatch, secure-input resume and final admission all still enforce a current org rule.
- Every local-device path that can expose project contents receives and proves the current effective cap.
- Old and new replicas both enforce copied denials. Devices that already conform keep working without the new capability. Stale authority fails closed.

---

## PR and release order

1. Wait for [cleanup slice 4](2026-11-30-pre-release-cleanup.md#4-connector-trigger-and-grant-cleanup)
   ([#1200](https://github.com/capybara-hq/core/pull/1200)) to merge before starting
   implementation. The slice also edits `automations/grant-rules.ts`.
2. Land and release the additive core SDK/device negotiation and enforcement (Task 4). This can
   land separately while the default platform reach is `machine` and the ceiling control is
   unpublished. Old and new peers remain interoperable.
3. Update and release `plugins/device-local` against that SDK, then update the affected entries
   in core `packages/kernel/bootstrap.json` to the published versions and integrities. Verify the
   pinned provider with both old and new device programs. Check each negotiated response with
   `matchesProjectReachAck`. If proof is missing or mismatched, fence new work for that device
   generation before another admission. Test refusal across worker replicas and after a reconnect
   of the same generation.
4. Land Tasks 1–3 and 5 as one core PR. Its expansion migration, switch to the new policy reader
   and old route/Platform operation removals ship together. Include the reach and profile control
   wiring and the relevant `AGENTS.md` changes. There is no intermediate main revision lacking
   unattended denials.
5. Land the contract migration after the old readers and writers have drained. The rc.157
   production upgrade completed that step on 2026-12-02, with migration 0212 applied and all three
   replicas on device-local rc.19. Drop the old-write triggers and functions, retired JSON settings,
   extension switch table and connector override data. Test against a populated expansion database
   and compare the new tool and Git rule rows before and after contract.

## Task 1. Expand and copy the org security settings

- [ ] Add a PostgreSQL test that seeds every shape in the spec. Assert tool and per-call denials,
      broad and repository Git targets, dormant keys, oversized/mixed arrays, status and policy
      sources, unrelated settings and repeatability. Invalid automation groups and non-array lists
      must cause one failed transaction that names all affected orgs and preserves their old data.
- [ ] Add the numbered SQL migration and typed schema for `org_tool_policies` and
      `org_git_push_denials`, the sequence-backed tool row revisions, org ownership and dark RLS.
      Copy source rules transactionally and preserve legacy keys/table for the old cohort. Retain
      old connector admin defaults for old readers and derive the declaration baseline for new code.
      Install the old-representation triggers in that same transaction after taking write-conflicting
      locks and copying the source policy.
- [ ] Add a scoped query and writer in `packages/kernel/src/tools` for the parent/per-call ranking,
      row revisions, catalog, bounded audited edits and separate Git target lookups. Test tenant
      isolation and an unrelated/no-op versus changed/recreated approval row.

## Task 2. Switch all admission paths and remove superseded routes in the expansion PR

- [ ] Check org policy in `tools/policy.ts` after connector availability and before grants. Carry the set of contributing
      `(tool_key, row_revision)` pairs into `tools/pipeline.ts` and the approval service.
      Recheck before the final durable start, including Agent dispatch, fixed role escalation,
      queued/resumed work and secure input. Assert that profiles, grants and stale attempts cannot
      satisfy a fixed ask, unrelated row edits preserve it, and delete/recreate requires approval.
- [ ] Replace grant and unattended checks in `automations/{unattended,grant-rules,automations.service,fire}.ts`
      and `tools/{approvals.service,git-push-policy}.ts`. Use the dedicated Git denial table for
      grant issuance, reuse and push admission. Verify the same old payload is processed by either
      replica and the existing unattended restrictions apply across the expansion.
- [ ] Remove the superseded automation, connector and extension policy routes and Platform
      mirrors when switching readers. Update registry and ToolSearch, preserve independent
      availability and audit/affected-agent review, and test stale tool maps against live denial.
- [ ] Test builtin, connector, extension and sub-agent calls, attended trials and unattended fail/wait.
      After expansion, try changing the retired org JSON policy fields or extension tool switches,
      or setting or clearing a
      connector admin policy. Assert each fails with `security policy moved; retry after the upgrade`
      and leaves the copied rules intact. Assert an unrelated update still succeeds. Test concurrent
      narrowing before durable admission and contract against the populated new tables.

## Task 3. Enforce profile choice and resolve existing roots

- [ ] Add `devices.allowedProfiles` through the platform config and publication paths. Extend org settings and the member permission view with the optional override and effective `allowedProfiles`. Reject wider org writes and clamp narrower platform changes, with the same precedence tests as network. Use `conversations/permission-profiles.schemas.ts` for the enum and `PermissionProfilesService` for validation at create and update. Route Platform and HTTP through this service. Use a conservative fallback for malformed storage and keep `request-approval` selectable.
- [ ] In the transactional platform/org writers, take authority before the root updates. Clear disallowed selected profiles' consent, bump revisions and record the existing permission transitions. Enforce the live allowlist in `sandbox/permission-facts.ts` and its approval, operation and runtime consumers. Ensure the stale profile's recorded auto-authorization cannot admit unstarted tool or device work. Add pertinent model-visible permission context data and the appropriate `DriftReason`, preserving replay of existing facts.
- [ ] Add tests for defaults, subsets, invalid storage, direct HTTP and Platform selection, no-device and child use, platform narrowing, org inheritance, profile removal while approvals wait, two-replica races, and re-allowing a previously reset choice. Check `test/conversations/permission-profiles.http.test.ts`, permission authority tests and the kernel replay reconstruction fixtures before and after changing request context.

## Task 4. Project reach authority and device enforcement

- [ ] Extend config and deployment storage/publication through `config/schema.ts` and the `sandbox/device-sandbox-settings.ts` and `permission-config-publication.ts` network precedence paths. Add the org override and comparisons in org settings and `sandbox/device-sandbox.ts`. Bind the effective reach to admission and consent facts. Report outside closure through the limiting platform/org layer in `effectiveDeviceSandbox`, with reason `reach`. Test the full order `workspace < paths < machine` with device/provider reports and changes that preserve or invalidate Full access consent.
- [ ] Extend provider authority types and scope parsing in `packages/plugin-sdk`, dial-in handshake and authenticated operation shapes in SDK and kernel, device enforcement in `packages/device/src/exec` and service operation entry points. Use the existing hello feature list and send reach authority only after negotiation. Test old/new peers at the default `machine` ceiling, owner reach equal to or narrower than the cap, and an unsupported device with a more permissive owner reach. The last case returns “Upgrade the device program.” Test stale generations and owner policy changes after binding.
- [ ] Coordinate the minimal provider changes in `capybara-hq/plugins` using that repo's AGENTS and skills. Cover forwarding through `plugins/device-local/src/provider.ts` for every affected operation family and reporting applied authority for the actual generation. Assert path siblings, stale selected projects, prep outside staging roots, background work, execution, services including already-running services, and eligibility for bounded instance providers. Use existing report freshness and narrowing helpers rather than introducing a provider-name branch. Pin the compatible provider releases and regenerate the SDK public API report and configuration docs.
- [ ] Use `PermissionCeilingWrites`, epoch and lock services, and acknowledged revocation for narrower reach, including active background work and services. Test both racing admissions and failures to confirm revocation. Use deterministic outbox IDs and existing durable operation or device IDs as processor inputs, reading current authority from their scoped rows. No delayed work stores a newly required field. Test a mixed queue with old payloads and new processing.
- [ ] Verify device and SDK conformance, including OS and Docker scope and unsupported provider behavior. Run configured live official provider tests where the environment supplies credentials. Document any unverified live cases in the implementation PR.

## Task 5. One security page and Platform parity

- [ ] Implement the consolidated security controller and shared DTOs, then `org-security.get` and `org-security.update` using the same service. Reuse org guards, the org authority/authorization recheck, audit and source/read-only behavior from other sandbox settings. Add project reach and the platform profile ceiling to existing super admin settings and adapt member permission and org settings responses. Prove interactive, PAT and Platform behavior, including refusal of a widening that arrives after a concurrent policy change and handoff links where needed.
- [ ] Add `apps/web/src/app/(app)/settings/security/{page,view}.tsx`, query definitions and cache invalidations. Use the form page and design components. Add separate Git repository-target controls, filter profile selectors with the authorized subset, distinguish fixed ask from deny in both languages, and remove the superseded editors while preserving other connector/extension/automation settings. Test localized controls, paging and dormant rules, stale revision and organization changes, inaccessible routes and profile pickers. Run `check:web-ui`, `check:i18n`, Platform parity and changed web tests.
- [ ] Amend the existing specs and the actual Sandboxes, Extensions and Platform tool rules in `AGENTS.md` listed in the spec when their behavior lands. Add changesets for the kernel, SDK, device and any other published package changed. For a new static check establish the failing fixture first, register it in `tools/checks/README.md` and shrink exception lists only.
- [x] The rc.157 production rollout served as the expansion rollout. The init migration applied
      0212, and Compose recreated the replicas. The 0212 fixture covers copied denials, fences and
      new-table writes with populated settings.
- [ ] Test contract against a populated 0212 database. Assert the fences and retired data are gone,
      active automation settings and connector baselines remain, and the new policy tables are
      untouched.

- [ ] From each implementation worktree run `pnpm verify --fast` followed by `pnpm exec vitest run <changed test files>` (including scoped race, replay and migration tests as applicable). Record the exact failing command and output, fix root causes, and retain the existing CI gate for container suites. Open draft issue-linked PRs with the verified behavior and any verification limits. Conventional Commits, no main pushes and no merge.
