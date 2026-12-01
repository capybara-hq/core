# Org Security Ceilings Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Enforce org tool policy and allowed profiles uniformly and carry an enforceable project-reach ceiling to devices.

**Architecture:** Store the org policy once and resolve it in the live tool and permission admission paths. Reuse permission authority publication for profile and project-reach changes, and bind the effective reach to the device's authenticated operation scope.

**Tech Stack:** TypeScript, NestJS, Kysely, PostgreSQL, BullMQ, Next.js, TanStack Query, Vitest and the Capybara device protocol.

**Spec:** [Org security ceilings](../specs/2026-12-01-org-security-ceilings-design.md).

## Global Constraints

- Await maintainer approval before writing any implementation. Verify [#1190](https://github.com/capybara-hq/core/pull/1190) remains part of the implementation baseline. Track work in [#1192](https://github.com/capybara-hq/core/issues/1192).
- One SQL conversion at the next free migration number. The conversion only narrows security. Retired settings get no runtime reader, job, CLI or upgrade note.
- Tool policy values are `allow | ask | deny`. Org asks are once-only human approval. Saved grants and profiles cannot satisfy them.
- Require `request-approval` in `allowedProfiles`. Reach is ordered `workspace < paths < machine`.
- Keep old job and outbox inputs usable. Use the strict device protocol version boundary and the serving-role cutover from the spec.
- Scope org queries, transact security writes, and put owed work on the outbox in the writer transaction.
- Use en/zh i18n and shared Platform route schemas. Keep the SDK API report, changesets and contradicted specs current.

## Review Focus

- No profile, grant, alternate key, persisted decision or stale map makes an org ask or deny weaker.
- Corrupt automation restrictions transfer to a durable default refusal, including old queued jobs and Git push.
- Role escalation, child dispatch, secure-input resume and final admission all still enforce a current org rule.
- Every local-device path that can expose project contents receives and proves the current effective cap.
- An old binary cannot serve post-conversion authority. Protocol mismatch, stale generation, failed revocation and widening without a qualifying human decision all close access.

---

## Task 1. Convert stored org policy and expose the authoritative query

- [ ] Add a migration test that seeds the design's full conversion matrix, applies the new migration once, and compares the exact settings, policy rows and malformed-list state. Include collisions between the same unattended/attended key, legacy Git spelling, dormant keys, explicit null, oversized arrays, connector policy sources, unrelated JSON settings and an empty org. Assert that a second execution preserves the converted state. Verify scoped policy DDL, org cascade, key uniqueness and enum constraints. Run the test against the pre-change schema to establish the missing conversion.
- [ ] Add the numbered SQL migration in `packages/kernel/src/migrations` using the next free number at merge. Add the typed table to `packages/kernel/src/db/kernel-schema.ts`. Convert org JSON, extension switches and connector-admin policy in the same SQL transaction. Apply the retired-format and release-gate decisions from the design. Keep unrelated connector status, drift and definition metadata. Preserve the exact old key normalization and deny semantics in data.
- [ ] Add a scoped repository/service in `packages/kernel/src/tools` for live effective row lookups, catalog listing, bounded patch and audit. Accept both tool key and per-call key, with one bound query and a deterministic max-rank result. Resolve Git authorization in the existing Git policy service using the same table. Validate editable keys and allow retaining or removing dormant saved rules. Keep a durable security revision for preconditions and approval binding.
- [ ] Exercise the conversion with real PostgreSQL. Add an org-scope test proving policy for a matching tool key in another org cannot influence the current org. Update the checked-in test portfolio when the chosen suite requires it.

## Task 2. Enforce tool ceilings on initial calls, resumes and grants

- [ ] Add policy tests in `packages/kernel/test/tools` covering builtin, connector with shared and personal credentials, extension, dispatch and child calls. Vary base and per-call keys, conflicting attended/unattended values, agent/member denial, unknown or disabled tools, remembered/task grant, role escalation, and all three profiles. The fixed org ask must yield once-only human approval. Its deny must prevent requests and effects. Verify fail and wait modes and attended trials.
- [ ] In `tools/policy.ts`, check org rules before the rest of the policy calculation and carry the fixed org approval requirement through `tools/pipeline.ts` and the approval service. Recheck at the existing final durable start boundary, including Agent dispatch, queued, resumed, stale and secure-input calls. Request a fresh approval if the saved approval does not bind the same current rule revision, exact input, definition and recipient. Cut off profile automation before looking up a recorded decision, including Full access in a no-device conversation.
- [ ] Replace grant prechecks and unattended facts readers in `automations/{unattended,grant-rules,automations.service,fire}.ts` and `tools/{approvals.service,git-push-policy}.ts`, including trial approvals that become task grants. Derive policy from scoped rows on the processor side using the old job or outbox identifiers. Assert the old payload resumes under the new table and that migration-blocked orgs cannot start, continue or create unattended grants. No legacy stored JSON fallback.
- [ ] Update registry and ToolSearch callers, replacing the org extension-off query with the single policy source while retaining org enablement, connector lifecycle and tool availability. Update extension/connector/org route bindings that exposed the retired controls. Assert stale or discovered tools still obey final admission. Preserve the existing audit and affected-agent review with a confirmation bound to the proposal.
- [ ] Run the policy, approval/resume, connector, sub-agent, automation and Platform parity tests. Add a two-replica admission race with a paused durable start seam and an org write on the other replica. Assert that a committed narrowing before admission creates no side effect, stable retries retain the existing once-only behavior, unrelated security edits and remove/re-add invalidate fixed approvals, and a no-op write keeps them valid.

## Task 3. Enforce profile choice and resolve existing roots

- [ ] Extend org settings validation and the member permission view with `allowedProfiles`. Use `conversations/permission-profiles.schemas.ts` for the enum and `PermissionProfilesService` for validation at create and update. Route Platform and HTTP through this service. Use a conservative fallback for malformed storage and keep `request-approval` selectable.
- [ ] In the transactional org writer, take org authority before the root updates. Clear disallowed selected profiles' consent, bump revisions and record the existing permission transitions. Enforce the live allowlist in `sandbox/permission-facts.ts` and its approval, operation and runtime consumers. Ensure the stale profile's recorded auto-authorization cannot admit unstarted tool or device work. Add pertinent model-visible permission context data and the appropriate `DriftReason`, preserving replay of existing facts.
- [ ] Add tests for defaults, subsets, invalid storage, direct HTTP and Platform selection, no-device and child use, profile removal while approvals wait, two-replica races, and re-allowing a previously reset choice. Check `test/conversations/permission-profiles.http.test.ts`, permission authority tests and the kernel replay reconstruction fixtures before and after changing request context.

## Task 4. Project reach authority and device enforcement

- [ ] Extend config and deployment storage/publication through `config/schema.ts` and the `sandbox/device-sandbox-settings.ts` and `permission-config-publication.ts` network precedence paths. Add the org override and comparisons in org settings and `sandbox/device-sandbox.ts`. Bind the effective reach to admission and consent facts. Include the conditional outside-sandbox closure when platform/org reach is restricted. Test the full order `workspace < paths < machine` with device/provider reports and changes that preserve or invalidate Full access consent.
- [ ] Extend provider authority types and scope parsing in `packages/plugin-sdk`, dial-in handshake and authenticated operation shapes in SDK and kernel, device enforcement in `packages/device/src/exec` and service operation entry points. Use the protocol version boundary in both directions. Assert old/new negotiation fails before an affected operation can be issued and old bindings, late acknowledgments, replayed requests and stale generations fail closed. Exercise owner-side narrowing after the kernel sampled owner facts.
- [ ] Coordinate the minimal provider changes in `capybara-hq/plugins` using that repo's AGENTS and skills. Cover forwarding through `plugins/device-local/src/provider.ts` for every affected operation family and reporting applied authority for the actual generation. Assert path siblings, stale selected projects, prep outside staging roots, background work, execution, services including already-running services, and eligibility for bounded instance providers. Use existing report freshness and narrowing helpers rather than introducing a provider-name branch. Pin the compatible provider releases and regenerate the SDK public API report and configuration docs.
- [ ] Use `PermissionCeilingWrites`, epoch and lock services, and acknowledged revocation for narrower reach, including active background work and services. Test both racing admissions and failures to confirm revocation. Use deterministic outbox IDs and existing durable operation or device IDs as processor inputs, reading current authority from their scoped rows. No delayed work stores a newly required field. Test a mixed queue with old payloads and new processing.
- [ ] Verify device and SDK conformance, including OS and Docker scope and unsupported provider behavior. Run configured live official provider tests where the environment supplies credentials. Document any unverified live cases in the implementation PR.

## Task 5. One security page, Platform parity and release gate

- [ ] Implement the consolidated security controller and shared DTOs, then `org-security.get` and `org-security.update` using the same service. Reuse org guards, the org authority/authorization recheck, audit and source/read-only behavior from other sandbox settings. Add project reach to existing super admin settings and adapt member permission and org settings responses. Prove interactive, PAT and Platform behavior, including refusal of a widening that arrives after a concurrent policy change and handoff links where needed.
- [ ] Add `apps/web/src/app/(app)/settings/security/{page,view}.tsx`, query definitions and cache invalidations. Use the form page and design components. Filter profile selectors with the authorized subset, distinguish fixed ask from deny in both languages, and remove the superseded editors while preserving other connector/extension/automation settings. Test localized controls, paging and dormant rules, stale revision and organization changes, inaccessible routes and profile pickers. Run `check:web-ui`, `check:i18n`, Platform parity and changed web tests.
- [ ] Amend all contradicted active decisions identified in the design in the PRs that implement them. Add changesets for the kernel, SDK, device and any other published package changed. For a new static check establish the failing fixture first, register it in `tools/checks/README.md` and shrink exception lists only.
- [ ] Before shipping, prove the explicit old/new authority transition in a staged deployment. Rehearse the concrete Compose maintenance window and its equivalent role shutdown in a replicated deployment. Keep PostgreSQL, Valkey and queued intent intact. Stage the compatible provider and device program, prove the old claim owners are exited and admitted work is settled or revoked, and record fail-closed behavior before and after the SQL conversion. Prove that old devices cannot bind to new gateways and upgraded devices cannot bind to old gateways. Do not enable affected serving on a cohort until its schema, plugin and device contract agree. Current deployment mechanics belong in existing deployment docs and release procedures, with no upgrade notes for pre-release retired settings.
- [ ] From each implementation worktree run `pnpm verify --fast` followed by `pnpm exec vitest run <changed test files>` (including scoped race, replay and migration tests as applicable). Record the exact failing command and output, fix root causes, and retain the existing CI gate for container suites. Open draft issue-linked PRs with the verified behavior and any verification limits. Conventional Commits, no main pushes and no merge.
