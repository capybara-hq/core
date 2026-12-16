# Device model P4 B/C public network cutover Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace layered public network choices on devices without an owner with a platform policy that an org can only restrict, and retire the obsolete controls in one fenced change.

**Architecture:** Resolve public access once under existing authority reads and check the installed boundary independently. Migration stages a verified replacement while admission is closed. The platform writer commits that baseline and all effects before evaluating startup config.

**Tech Stack:** TypeScript, NestJS, Zod, Kysely, PostgreSQL, transactional outbox, BullMQ, Next.js, Vitest.

**Spec:** [Approved B/C and publication rules at a3445a769](../specs/2026-12-16-device-model-p4-cleanup-addendum.md), [device model §6.5 and amended §6.6](../specs/2026-12-06-device-model-simplification-design.md). Supersedes the corresponding parts of [P4 T3–5](2026-12-11-device-model-simplification-p4-cleanup.md) for #1556.

## Global Constraints

- Assume A merged first. A owns catalog request retirement, its SQL and refusal. Keep its 404, audits and private/port paths. Leave extension `org_network_allowances` and `ctx.net` alone. B/C replaces the editor A retained. No SDK or plugins change, new private grant design, T7–9 sweep or issue closure.
- One branch and release unit including web. Intermediate commits are review points only. Before SQL fence **all** old binaries, CLI writers, workers, gateways, config watchers and queued legacy writes. Freeze old policy inputs, quiesce creates and drain or verifiably stop wider work including background commands, services and external instances. Record evidence in the PR. Block on uncertainty. Keep the fence through publication and convergence. Never run an old binary on the new storage.
- Preserve #1427, D1, migrations 0280–0283 and their privileges, all six D1 T12 columns, dated directory withdrawal, grant repair, erasure evidence and outstanding obligations. Assume neither reset nor cutover. Keep permission writer and module names and every unrelated consumer in the addendum inventory.
- Use org scope or reasoned `asPlatform` with deployment-wide org-filter markers, ordered platform → org → device → root authority, locked epoch comparisons, mandatory transactions for effects, no remote calls under transaction. Keep command review, abort and lease fencing. No local authority cache.
- Work from the post-A main tip in a task worktree. Read AGENTS.md and adding-config, writing-migrations, writing-kernel-api, writing-device-providers, replay-evals and writing-web-ui. For subagents use wave-planned-subagent-development, serial independent review for migration, authority and replica work.
- Paths below use K = `packages/kernel/src`, T = `packages/kernel/test`, W = `apps/web`. Run from root. Each red step gives a Vitest filter command, reused for green. Stage only the named task changes before each commit. Extend existing suites unless marked new. No sleeps.

## Review Focus

- Reject malformed v3 profiles even with a matching hash and valid-looking v4 substitutions with a stale baseline digest (T2, T5).
- After SQL commit, losing both rows cannot turn existing authority into a fresh install. Rejected activation never restores PG or repeats effects (T2, T5).
- A shadowed obsolete source or a removed hot leaf must not leave a partially applied reload (T3, T5).
- A wildcard replacement can both narrow and widen. Adding or removing an already covered host must preserve verified service reuse (T1, T4, T6, T8).
- A live instance without a Browser row and an older narrower installed list both require honest admission and display (T4, T6, T8).

---

## File map and execution order

K/sandbox owns policy, publication, intent effects and applied evidence. K/config and K/infra/config own source validation and local exposure. K/migrations owns the only old-format reader. K/identity, K/orgs, K/devices and K/platform share the HTTP decisions. W renders server facts. Execute in order. Keep existing production callers on their current path while preparing pure helpers. Switch each caller once. Only the complete branch may ship.

### Task 1. Define coverage and policy differences

**Files** — Create K/sandbox/public-network.ts. Use K/sandbox/{device-sandbox,modes}.ts and T/sandbox/device-sandbox.test.ts.

**Interfaces** — Export `PublicNetwork = { mode: "open" | "allowlist", hosts: readonly string[] }`, `resolvePublicNetwork(platform: PublicNetwork, org: { hosts: readonly string[] } | null | undefined): PublicNetwork`, `within(a: PublicNetwork, b: PublicNetwork): boolean`, `sameCoverage(a: PublicNetwork, b: PublicNetwork): boolean` and `networkDelta(before: PublicNetwork, after: PublicNetwork): { narrowed: boolean, widened: boolean }`.

- [ ] Add table tests using a = a.example.com, b = b.example.com, c = c.example.com and L(hosts) for an allowlist.

```ts
expect(resolvePublicNetwork(open, null)).toEqual(open)
expect(resolvePublicNetwork(open, L([a]))).toEqual(L([a]))
expect(resolvePublicNetwork(L([a,b]), undefined)).toEqual(L([a,b]))
expect(resolvePublicNetwork(L([a,b]), L([b,c]))).toEqual(L([b]))
expect(resolvePublicNetwork(L([a]), L([b]))).toEqual(L([]))
expect(resolvePublicNetwork(open, L([]))).toEqual(L([]))
expect(resolvePublicNetwork(L(["*.example.com"]), L([a,"example.com"]))).toEqual(L([a]))
expect(networkDelta(L([a,b]), L([b,c]))).toEqual({narrowed:true,widened:true})
const wildcard = L(["*.example.com"]), redundant = L(["*.example.com", a])
for (const [from, to] of [[wildcard, redundant], [redundant, wildcard]] as const) {
  expect(sameCoverage(from, to)).toBe(true)
  expect(networkDelta(from, to)).toEqual({narrowed:false,widened:false})
}
expect(sameCoverage(wildcard, L([a]))).toBe(false)
```

- [ ] Run `pnpm exec vitest run packages/kernel/test/sandbox/device-sandbox.test.ts`. Expect missing exports.
- [ ] Implement both directions of wildcard coverage via `coversHost` and `intersectHosts`. Keep narrower patterns, sorted and unique. Test nested wildcards in reverse order. Open covers all and has no effective hosts. Keep dormant platform hosts separately. Narrowed means !within(before, after), widened means !within(after, before). Define sameCoverage by mutual containment of validated policies. Use this for effective public reach only. Preserve exact configured inputs in the canonical fingerprint, including distinct redundant patterns.
- [ ] Repeat for PASS including unchanged coverage after reordering or redundant entries.
- [ ] Commit `feat: resolve ownerless public access by coverage`.

### Task 2. Verify and stage the frozen database

**Files** — Create K/migrations/NNNN_device_public_network.sql and T/migrations/device-public-network.test.ts (integration, follow 0208.test.ts). Choose next free number after A at execution. Add staging type in K/db/kernel-schema.ts.

**Interfaces** — Singleton `permission_config_stage(id text primary key check (id = 'platform'), previous_hash text not null, baseline jsonb not null, baseline_hash text not null)`. Constrain both hashes to lowercase 64-hex. previous_hash binds the active v3 row for CAS. baseline_hash independently binds the canonical v4 bytes staged by SQL. Active table remains the sole publication. Only temporary SQL functions understand v3.

- [ ] Freeze independent golden objects and lowercase hashes from the pre-change TS parser now. Store the vectors in the migration test so retiring the v3 parser leaves no runtime dependency. Include unsorted valid profiles and repeated hosts, configured and absent profiles, both source tags, mixed org settings, per-device none, malformed old restrictions and empty database. Run SQL directly twice as well as through the migrator.

```ts
expect(activeAfterSql).toEqual(activeV3)
expect(stage).toEqual({id:"platform",previous_hash:v3Hash,baseline:v4Baseline,baseline_hash:v4GoldenHash})
expect(storedNetwork).toEqual({mode:"allowlist",hosts:[]})
expect(restrictedOrg.deviceNetwork).toEqual({hosts:[]})
expect(unrestrictedOrg.deviceNetwork).toBeUndefined()
expect(preservedRowsAfter).toEqual(preservedRowsBefore)
```

- [ ] Run `pnpm exec vitest run packages/kernel/test/migrations/device-public-network.test.ts`. Expect missing migration.
- [ ] Build strict validators in pg_temp. Lock active and staged rows and inspect **before** referencing dropped columns. Reject missing or surplus fields even when SQL comparisons yield NULL. Check JSON types, exact keys including nested objects, no explicit null, numeric version, outside allowed/off, optional reach workspace/paths/machine, egress none/allowlist, orgHosts extend/within, mode open/allowlist. Tags are exactly {"kind":"deployment-setting"} or {"kind":"configured","value":…}. Match SDK validateAllowHost including label rules, optional leading wildcard, internal suffix and IP rejection, max 253 characters, max 4096 entries before deduplication. Match K/conversations/permission-profiles.schemas.ts, 1–3 unique profiles including request-approval, emit selected entries in request-approval, approve-for-me, full-access order. Reject duplicates even if a normalized hash would match.
- [ ] Reconstruct compact JSON with fixed literals, escaped scalar tokens and comma joins, sorted distinct ASCII hosts under C collation. No JSONB display serialization. V3 key order is `version,outsideSandbox,allowedProfiles?,projectReach?,network,egress,orgHosts,allowHosts`, network `default,ceiling`, tag `kind,value?`. V4 order is `version,allowedProfiles?,network`, network `mode,hosts`, both independently tagged. Omit absent keys. Check UTF-8 octets ≤65536 and `encode(sha256(convert_to(compact,'UTF8')),'hex')` against fingerprint. Test 65536/65537 bytes, extra keys, unknown version, invalid tags, missing required profile, tampered hash and rollback before any loss.
- [ ] Branch before any reset. Valid v4 with no stage returns immediately including after later admin edits. For pending verified v3 regenerate the baseline from v3 and require previous_hash, strict baseline and baseline_hash all to match before returning unchanged. Reject inconsistent combinations without repairing the stage. Test changed profiles with both stale and recomputed digest on SQL replay.
- [ ] Missing active requires no stage and a deployment-wide absence of authority. Check for any devices (including deleted), device_instances, permission_authority_epochs, sandbox_operation_intents, conversations with non-null permission_consent or permission_profile different from the SQL default approve-for-me, deployment_settings keys devicesNetwork/devicesAllowedProfiles/devicesOutsideSandbox/devicesProjectReach or orgs.settings keys deviceNetwork/allowedProfiles/outsideSandbox/projectReach. Count key presence even for empty, null or malformed values. Abort on any hit or inconclusive read. Share this test matrix with T5. A fresh full migration chain with no authority skips seeding and staging and proceeds to guarded column removal. Replay must tolerate absent columns.
- [ ] For verified unstaged v3 build v4 with both tags deployment-setting and identical canonical configured profiles if present. Compute baseline_hash in SQL from that compact v4 UTF-8 representation using the same SHA-256 rule. Insert previous_hash, baseline and baseline_hash together before the resets. Compare to an independently fixed TS v4 golden digest for both absent and configured profiles. Capture affected org IDs **before** drops from old deviceNetwork keys and device overrides (non-null mode or nonempty/invalid hosts, include uncertain cases). Replace those org choices with explicit empty lists even if only one device was restricted. Strip org outsideSandbox/projectReach, preserve siblings, fail on unparseable containers that would lose siblings. Upsert PG devicesNetwork as above even if all orgs override. Delete only devicesOutsideSandbox and devicesProjectReach. Keep devicesAllowedProfiles and org profile restrictions intact.
- [ ] Drop only devices.network_mode and network_hosts with IF EXISTS and reasoned destructive markers. Guard identifiable outstanding incompatible writes. Keep instance_limits, network generations, old audit/events, grants and unrelated jobs. Stage is the durable obligation while publication is fenced. SQL creates no active epoch or provider side effect.
- [ ] Repeat for PASS including forced RLS migration context, fresh full chain, transaction fault and replay after later v4 PG edits. Compare canonical bytes to TS fixtures independently of JSONB key order.
- [ ] Commit `feat: stage verified device policy conversion under the offline fence`.

### Task 3. Replace the config sources and projection together

**Files** — K/config/{schema,load,env}.ts, K/infra/config/kernel-config.service.ts, K/sandbox/{device-sandbox-settings,permission-config-publication}.ts, K/orgs/device-network-setting.ts, docs/config.md. T/config/{env,load,device-sandbox-config,permission-config-publication}.test.ts.

**Interfaces** — Keep `resolveConfig`, `permissionConfigProjection(config: KernelConfig): PermissionConfigProjection`, `parsePermissionConfigProjection(input: unknown): PermissionConfigProjection`, `permissionProjectionFingerprint(projection: PermissionConfigProjection): string`. Replace network view with mode, hosts, per-field `sources` (env/file/nacos/db/default) and `locked` booleans.

- [ ] For each retired path test file, Nacos, env leaf and parent JSON including CAPYBARA_DEVICES, CAPYBARA_DEVICES__NETWORK and CAPYBARA_SANDBOX__LIMITS. Include invalid lower sources hidden by winning overrides, parent/child conflicts, removal and mixed hot changes.

```ts
expect(() => resolveConfig(rawWithRetiredKey, env)).toThrow()
expect(view.sources).toEqual({mode:"env",hosts:"db"})
expect(view.locked).toEqual({mode:true,hosts:false})
expect(permissionConfigProjection(unset)).toEqual({version:4,network:{
  mode:{kind:"deployment-setting"},hosts:{kind:"deployment-setting"}}})
expect(() => parsePermissionConfigProjection(v3)).toThrow()
```

- [ ] Run `pnpm exec vitest run packages/kernel/test/config/{env,load,device-sandbox-config,permission-config-publication}.test.ts`. Expect old projection or accepted retired paths.
- [ ] Replace refuseDefaultAboveCeiling with per-source validation before deepMerge. Check raw source and parsed envOverrides independently, including raw env paths before collisions can overwrite a retired leaf. Reject devices.network.{default,ceiling}, devices.outsideSandbox, devices.projectReach including ceiling, sandbox.limits.{egress,allowHosts,orgHosts}. Keep unrelated config and env conflict handling. Reject malformed mode/hosts at source. Use optional hot platformOnly fields with English meta, no schema defaults masking PG. Retain devices.allowedProfiles. Remove DEFAULT_SANDBOX_ALLOW_HOSTS and its registry fallback. Prove an unconfigured install denies public access even to registry.npmjs.org.
- [ ] In **both** HOT_APPLIERS (live-read no-ops) and PERMISSION_CONFIG_PATHS replace obsolete entries with exactly devices.network.mode, devices.network.hosts and devices.allowedProfiles for permission config. Test service construction, each leaf alone, removal to undefined and publication before any local change. Preserve unrelated appliers.
- [ ] Implement strict v4 only using T2 order and bounds with AllowedProfilesSchema. Hash configured winners and absence tags only. Use fieldSource for both new leaves and retain source-only changes even when values match. Keep array order canonical, distinguish configured [] from absent, exclude PG and resource limits. Resolve each field env > file or Nacos > PG > default allowlist/[] under lock. Parse PG strictly, deny on corrupt policy, warn without values. Org missing/null follows, invalid stored list denies. Keep 200 org hosts and SDK validation, reject duplicate org entries.
- [ ] Run `pnpm gen:config-docs && pnpm check:config-docs` and repeat focused tests for PASS. Update stale load and startup warning fixtures with the changed fields.
- [ ] Commit `feat: validate public network sources and fingerprint v4 permissions`.

### Task 4. Publish scoped effects and reconcile running instances

**Files** — K/sandbox/{permission-ceiling-writes,operation-intents,service-network-jobs,service-network-authority,device-services,jobs,sandbox.service}.ts, K/infra/outbox/registry.ts, K/runtime/maintenance.ts. T/sandbox/{exec-intents.dual,approval-only-profiles.dual,service-network-delivery,instance}.test.ts and T/tools/maintenance.test.ts.

**Interfaces** — Add `PermissionCeilingWrites.publishNetworkLocked(change: NetworkChange): Promise<void>` (mandatory transaction). Export `NetworkChange = { orgId?: string, policies: ReadonlyMap<string, { before: PublicNetwork, after: PublicNetwork }>, conversion: boolean, profiles: readonly PermissionProfile[] }`. Absent orgId means platform writer. Conversion uses all org IDs and ignores before. Use T1. Reuse `SandboxService.applyLimitsIfRunning(use, signal)`.

- [ ] Exercise a changed org alongside an unchanged one and an owner device. Cover admitted, dispatching, started-or-unknown and background-running, a revoked tag whose start reply arrives late, a service lease and an instance with no service row.

```ts
expect(revokedDeviceIds).toEqual([affected])
expect(cancelPending).toBe(true)
expect(fullRevisionAfterMixed).toBe(fullRevisionBefore + 1)
expect(fullRevisionAfterPureRemoval).toBe(fullRevisionBefore)
expect(untouchedRootsAfter).toEqual(untouchedRootsBefore)
expect(instanceJobWithoutService).toBeDefined()
expect(equivalentEdit.networkJobs).toEqual([])
expect(equivalentEdit.revokedTags).toEqual([])
expect(equivalentEdit.fullRevision).toBe(fullRevisionBefore)
```

- [ ] Run `pnpm exec vitest run packages/kernel/test/sandbox/{exec-intents.dual,approval-only-profiles.dual,service-network-delivery,instance}.test.ts packages/kernel/test/tools/maintenance.test.ts`. Expect missing writer or no job.
- [ ] Under the held writer, freeze old and next effective maps from the same locked snapshot. Classify by provider declaration and durable owner evidence for existing scopes/consents. Startup precedes extension load. Never infer owner from creator or require a live provider for conversion. Treat unknown scope conservatively, preserve proven owner decisions and recheck declarations before provider delivery. Use the existing owner exclusions in permission-ceiling-writes, including owner browse and rules-bearing scopes.
- [ ] Delegate epoch and revocation to publishLocked. Preserve false (epoch only), true (scope) and predicate (selected intents plus refresh), independent Full revision and root reset. For each narrowing take intents whose admitted public reach exceeds next, including wildcard loss, open and uncertain old reach. Conversion takes all potentially affected ownerless work. Preserve trackExec, exact tags, cancel-pending and transactional sandbox-operation-revoke. Request started-service refresh on narrowing. Widening or uncertain conversion invalidates only affected non-owner Full consent via invalidateDeviceConsentUnderPlatform or org-scoped Full reset. Never relock descendants under platform. Mixed changes do both. Keep profile reconciliation and transition records independent.
- [ ] For ordinary network-only edits with T1 sameCoverage, test both wildcard fixtures. Retain publication, audit and epoch semantics with false as the third argument of publishLocked when the entire scope is equivalent. Skip network revocation, Full reset, service invalidation and instance work. Leave earlier pending debt intact. Conversion and independent profile effects remain mandatory.
- [ ] For affected services owe generation replacement via invalidateServiceNetwork and existing stop/refresh delivery. It can update zero rows. For each changed ownerless instance independently enqueue `sandbox-network-apply` on cap-kernel-maintenance via the existing outbox and maintenance worker, data `{orgId,deviceId,level,epoch}`, deterministic ID `sandbox-network-apply-<level>-<epoch>-<deviceId>`. Register ownership and replay semantics. Audit origin, scope and change in the same transaction as epochs, revokes, stops and jobs. Inject outbox failure and assert total rollback.
- [ ] In delivery enter job org scope, verify current publication, re-read current rules under the existing fenced lease path, never replay captured policy. Skip deleted or confirmed stopped instances and owners. Never create or wake. Use pending evidence and quarantine on unsupported allowlist or uncertain narrowing. Require verified suspension before settling an unsupported target. Lost acknowledgement or unresolved stop stays owed. Older completions cannot clear newer generations. Keep streams/reuse blocked until service and instance evidence agree.
- [ ] Repeat for PASS with duplicate delivery, worker crash, stale completion and rollback. Verify no changes to account/offboarding, root rebinding, enrollment, grant, retention or forwarded lock-only paths in the spec inventory.
- [ ] Commit `feat: publish network revocations and reconcile installed boundaries`.

### Task 5. Commit conversion before candidate initialization

**Files** — K/sandbox/permission-config-publication.ts, K/lifecycle/kernel-lifecycle.ts, K/infra/config/kernel-config.service.ts, K/infra/database/transaction-host.ts (startup transaction boundary), T/config/{permission-config-activation,permission-config-activation.dual,permission-config-publication}.test.ts, T/lifecycle/{start-order,graceful-shutdown}.test.ts.

**Interfaces** — Keep `initialize(options?: PermissionConfigInitializeOptions): Promise<PermissionConfigInitialization>`, `publish(before: KernelConfig, next: KernelConfig): Promise<void>`, `assertCurrent(): Promise<void>`. Add private mandatory `consumeStageLocked(): Promise<void>` and `assertFreshLocked(): Promise<void>` using T2–4.

- [ ] Start two replicas on committed T2 state. Inject failure after CAS before outbox commit, after conversion commit before initialization, and after delivery before acknowledgement. Assert each boundary independently.

```ts
expect(afterFailedCas).toEqual(committedMigrationSnapshot)
expect(afterRejectedActivation.stage).toBeNull()
expect(afterRejectedActivation.activeHash).toBe(baselineHash)
expect(afterRejectedActivation.pg).toEqual(committedMigrationSnapshot.pg)
expect(conversionAuditCount).toBe(1)
expect(replayEffects).toEqual(firstCommittedEffects)
await expect(staleReplica.assertCurrent()).rejects.toThrow()
await expect(validShapeTamper.initialize()).rejects.toThrow()
expect(await validShapeTamper.snapshot()).toEqual(tamperedBeforeStartup)
await expect(bothMissing.initialize()).rejects.toThrow()
await expect(bothMissing.assertCurrent()).rejects.toThrow()
expect(await bothMissing.snapshot()).toEqual(beforeRejectedSeed)
```

- [ ] After SQL commit change only staged allowedProfiles from ["request-approval"] to ["request-approval","full-access"] with previous_hash, baseline_hash and active untouched. Prove strict v4 parsing succeeds. Repeat with absent profiles made explicit and with only baseline_hash changed. For normal startup and explicit activation require failure before CAS, intact stage and no epoch, profile, audit or outbox effects.
- [ ] Delete **both** active and stage after committed migration with devices and permission records present. Race two ordinary starters, then try activation. Require no insert, no conversion effects and closed admission. Repeat with each T2 authority witness and only its required foreign-key dependencies, including just the reset PG empty list and a record visible only in another org under enforced RLS. Race two starters on a truly fresh database as a positive control and expect one initialized and one matching.
- [ ] Run `pnpm exec vitest run packages/kernel/test/config/permission-config-{activation,activation.dual,publication}.test.ts packages/kernel/test/lifecycle/{start-order,graceful-shutdown}.test.ts`. Expect old version rejection or missing effects.
- [ ] Validate startup sources before publication. Capture the validated candidate once. Before initializeLocked run consumeStageLocked in its **own committed** runStartupActivation with the same shutdown signal and remaining budget (requires_new outside startup). Acquire platform writer first and reread stage. A missing stage only ends this transaction. With stage present lock its row, validate strict baseline v4 with both deployment tags and require permissionProjectionFingerprint(parsedBaseline) === stage.baseline_hash before any write. Never regenerate the stored digest at startup. Reject mismatch even for a structurally valid replacement. CAS active platform fingerprint from previous_hash via replaceLocked, require one row, use baseline plus locked PG, never local candidate, for T4 conversion. Reconcile allowed profiles with preserved PG and org restrictions. Delete exactly that stage last. No runtime v3 parser, delete/reseed or fallback. Abort keeps stage, frozen PG and closed admission. **After SQL commit retry forward only**, including on interruption, hash conflict or lost commit response. Never restore legacy columns, policies or old binaries.
- [ ] Start a second transaction for existing initializeLocked. Reacquire the platform writer, reread stage and active and reject any remaining stage. When active is missing always reject activation. Only for ordinary startup with no active row call assertFreshLocked before inserting, in this same transaction. Assert the platform lock, use asPlatform with deployment-wide org-filter markers and run T2’s full absence checks against surviving storage without reading dropped columns. Do this before any lazy epoch creation. Failure aborts initialization. Hold the writer through insert and commit so a waiting starter sees the winner.
- [ ] With a verified active v4, matching returns matching or already-active before stale expected-hash comparison. Different returns mismatch and logs active/candidate hashes. A change requires explicit `--activate-permission-config <current-v4-hash>`. A v3 expected hash cannot authorize it. Reject a stale expected hash for a different target and corrupt v4. No rejection can roll back the baseline. Test two different activations from one hash, one winner, and same-target replay. Corrupt the stage, remove the active row or change its fingerprint between SQL and startup and require closed admission without initialization.
- [ ] Block assertCurrent on pending stage, missing, invalid or mismatched active data. For normal activation and reload under the platform lock derive **before from verified publication**, after from candidate, both with the same locked PG and org choices. Never derive the old side from the reloaded singleton or from PG after an edit. Compare effective maps with T1, CAS and invoke T4 and reconcileAllowedProfilesLocked atomically. A matching target repeats nothing. Deny an outdated writer. Only after commit expose local fields, provenance, listeners and other hot changes. Serialize competing reloads. A failed parse, absent publisher or CAS failure retains last good state as a unit.
- [ ] Repeat for PASS including fresh startup, configured/absent profiles, mismatched external open config after migration, env masking, hot leaf deletion, shutdown and restart through durable convergence.
- [ ] Commit `feat: commit staged permission conversion before startup activation`.

### Task 6. Use one policy for admission, services and recorded context

**Files** — K/sandbox/{permission-facts,device-sandbox,modes,operation-authority,operation-rules,sandbox.service,device-services,service-network-authority,managed-device-context,network-grants}.ts, K/device-access/{host-services,viewer}.ts, K/runtime/{permission-context.service,context/permission-profile}.ts, K/tools/{network-asks,approvals.service,pipeline,builtins/sandbox/common}.ts. T/sandbox/{operation-rules.unit,sandbox.service,device-services,managed-device-context,network-grants}.test.ts, T/tools/{network-approvals,network-asks-service}.test.ts, T/evals/reconstruct.test.ts.

**Interfaces** — Keep PermissionFacts.deviceSandboxFacts without pending device override, networkOfSandbox, operationRulesFor, baselineRules and verifiedNetwork. Pass T1 policy as `{kind:"open-public",hosts:[]}` or `{kind:"allowlist",hosts:string[]}`. Use existing applied and pending evidence separately.

- [ ] Run `pnpm exec vitest run packages/kernel/test/evals/reconstruct.test.ts` for a green baseline before request changes. Add same-org owner and ownerless tests for create, resume, admission, claim, service reuse, preview and model context. Include a creator-owned account on an instance.

```ts
expect(instanceRules.publicNetwork).toEqual({allowlist:[]})
expect(instanceRules.privateHosts).toEqual([])
expect(ownerRules.publicNetwork).toBe("open")
expect(unsupported.code).toBe("device.provider_no_allowlist")
expect(staleServiceRequests).toHaveLength(0)
expect(equivalentEdit.reusedHandle).toEqual(installedHandle)
expect(equivalentEdit.providerUpdates).toHaveLength(0)
expect(equivalentEdit.pendingNextUse).toBe(false)
expect(equivalentEdit.pendingFilesReset).toBe(false)
expect(reconstructed.drift).toEqual([])
```

- [ ] Run `pnpm exec vitest run packages/kernel/test/sandbox/{operation-rules.unit,sandbox.service,device-services,managed-device-context,network-grants}.test.ts packages/kernel/test/tools/{network-approvals,network-asks-service}.test.ts`. Expect stale layered policy.
- [ ] Replace both layered facts and standing ceiling computations with T1. Branch on deviceHasOwner. Preserve ownerDeviceSandbox, local switches, current enrollment/server consent, owner decisions, owner workspace, bindings and directory checks. OperationRulesService.rulesLocked validates an owner workspace. Keep instances on the operationRulesFor baseline path with instance writes, own loopback, no outside execution and empty private additions. No providerLayerOf fallback capability. Docker private approval remains separate, E2B explicitly refuses. Keep metadata, private, link-local and host-service targets closed.
- [ ] Use current publication and locked epochs for availability, operation admission/dispatch, devicePolicy, deviceLimits, ceilingLimits, limitsState, create/reuse and service baselines. In modes.ts replace sameAppliedExact’s literal host-set comparison for public policy with `sameAppliedCoverage(a: AppliedLimits | null | undefined, b: AppliedLimits): boolean`. Require known valid evidence of the same network kind and T1 sameCoverage. Use it in mustApply, verifiedNetwork and limitsState. Align appliedWider and appliedLacksHost with T1 directional checks. Keep installedWider’s conservative malformed-report handling. Compare through a validated view without rewriting installed evidence.
- [ ] Test both T1 redundant edits on an already running instance and service after the replica has adopted the publication. Require successful admission and service reuse without a policy-driven provider update, service generation replacement or pending indicator. Ordinary lease fencing still advances as required. Preserve exact handle, fence, generation, lease, service acknowledgement and private/port checks. Missing, malformed, pending or stale-generation evidence still blocks reuse even with equal host coverage. Test a real wildcard loss and gain as controls. Reconcile or withhold wider, pending, missing and uncertain evidence. Show target separately while narrower installed rules remain. Quarantine running incapable providers and refuse even [] with device.provider_no_allowlist. Keep open-network refusal actionable without sandbox-mode advice. Preserve host consent, stop debts and service network acknowledgements.
- [ ] Remove own-list additions and offers through approvals, asks, pending decisions and grant replay. Refuse stale widening before dispatch. No once, standing or automation grant may exceed the resolved public policy. Keep A's admin refusal, historical decision decoding, private and Browser requests. Render English model facts from the same snapshot as previews. Log changed model-visible input append-only, use recorded facts on replay, add DriftReason and DRIFT_ORDER coverage in K/evals/reconstruct.ts for any new independent input.
- [ ] Repeat both commands for PASS including zero drift after later settings changes.
- [ ] Commit `feat: enforce ownerless policy across operations and services`.

### Task 7. Switch HTTP and Platform writers and remove device edits

**Files** — K/identity/settings.ts, K/orgs/{settings.controller,settings.service,security-settings.service}.ts, K/devices/{devices.controller,devices.service,devices.schemas,dto}.ts, K/db/kernel-schema.ts, K/platform/ops/{admin,orgs,org-settings,devices}.ops.ts, K/sandbox/{permission-authority.module,permission-ceiling-writes,device-sandbox-settings}.ts, K/errors.ts. T/{admin/admin.http,identity/settings,orgs/settings,orgs/security-settings,devices/devices.http,devices/sandbox-state,platform/ops-admin,platform/ops-channels-settings,platform/ops-devices-skills,platform/permission-lock-order}.test.ts.

**Interfaces** — Strict admin PUT `devicesNetwork: {mode?: "open" | "allowlist", hosts?: string[]}` with at least one unlocked leaf, merge into complete PG pair. Org PATCH `deviceNetwork?: {hosts:string[]} | null`. GET returns stored org choice, platform view and effectiveNetwork. Keep security PATCH for profiles. Use T1, T3–5.

- [ ] Test each HTTP and corresponding Platform path with stale keys, interactive roles and tokens. With platform [a] and stored [a] try adding c, replacing a with *.example.com and clearing. Also test platform wildcard and stored concrete with another covered host.

```ts
expect(tokenClear.statusCode).toBe(400)
expect(latentAddition.statusCode).toBe(400)
expect(storedAfterRejectedWrite).toEqual(storedBefore)
expect(adminFollow.effectiveNetwork).toEqual(platformPolicy)
expect(afterPgChange.fingerprint).toBe(beforePgChange.fingerprint)
expect(afterPgChange.epoch).toBeGreaterThan(beforePgChange.epoch)
expect(deviceNetworkPatch.statusCode).toBe(400)
```

- [ ] Run `pnpm exec vitest run packages/kernel/test/{admin/admin.http,identity/settings,orgs/settings,orgs/security-settings,devices/devices.http,devices/sandbox-state,platform/ops-admin,platform/ops-channels-settings,platform/ops-devices-skills,platform/permission-lock-order}.test.ts`. Expect old fields accepted or PG effects missing.
- [ ] Recheck membership or super admin inside transaction, take existing authority locks in order and verify current publication before resolving. Snapshot before mutation by value. Compare after with the same locked platform and org inputs. PG-only edits go through T4 even though hash excludes PG. Roll back settings, audit, profile transitions and outbox together. Prevent stale replica GET/preview from reporting wider access. Keep allowed profiles, tools, git push and resources.
- [ ] Reject locked leaves and obsolete fields including mixed valid/obsolete bodies. Org admin writes within platform only. For tokens and Platform require a non-null list covered by current platform, prior stored list if present, and current effective rules. Also compare effective before/after. Reject latent expansion even when masked, permit [] and covered narrowing from follow. Only interactive authorized admins may widen within bounds or follow. Maintain interactive admin handoffs for deployment writes. Align schemas, role checks, descriptions and errors on GET/PUT admin, GET/PATCH org, security PATCH and Platform.
- [ ] Remove devices.set-network, per-device PATCH network, own-list writes, previews of edits, layer hints, network columns in types and readers, obsolete reach widening and outside admin logic. Keep rename, keepAwake, lifecycle, teardown revocation and independent epochs. Search for remaining production callers including K/extensions/isolated/codecs/{device-provider,device-provider-errors}.ts before pruning helpers/errors. Keep provider refusals, live owner controls, historical audit and event decoding.
- [ ] Repeat for PASS and run `pnpm check:platform-ops && pnpm exec vitest run tools/checks/test/platform-parity.test.ts`. Require parity with A intact and no widening via tokens.
- [ ] Commit `feat: restrict organization policy edits and retire device network settings`.

### Task 8. Render scope and installed access in both locales

**Files** — W/src/app/(app)/{admin/settings,settings/sandbox,settings/security}/view.tsx and associated loading states, W/src/components/{DeviceOverviewSection,conversation/NetworkFacts,conversation/PermissionPicker}.tsx, remove DeviceNetworkSection.tsx, W/src/lib/{admin,devices,org-settings,org-security,permissions,query/owner}.ts, W/src/dev/catalog/{admin-pages,conversation-blocks,device-page}.tsx, W/messages/{en,zh}.json. W/test/{admin-settings,settings-sandbox,org-security,device-page,network-facts,permission-picker,conversation-permissions,device-approvals}.test.tsx and W/test/device-network-save.test.ts.

**Interfaces** — T7 response and payloads via defineQuery and useAppMutation. Use T6 applied, effective and pending facts without recomputing authority on the client.

- [ ] Replace editor-save tests with request and cache assertions. Include SSR/loading, role changes, failed saves and old links. Render both T6 wildcard fixtures with different installed and configured lists but equivalent access. Verify device details, conversation facts and picker use the server’s availability and pending flags.

```ts
expect(adminPayload).toEqual({devicesNetwork:{hosts:[]}})
expect(orgDenyPayload).toEqual({deviceNetwork:{hosts:[]}})
expect(orgFollowPayload).toEqual({deviceNetwork:null})
expect(memberEditors).toHaveLength(0)
expect(pendingWidening.shownAvailableHosts).toEqual(installedHosts)
expect(equivalentEdit.showsPendingChange).toBe(false)
expect(equivalentEdit.showsServiceAvailable).toBe(true)
```

- [ ] Run `pnpm exec vitest run apps/web/test/{admin-settings,settings-sandbox,org-security,device-page,network-facts,permission-picker,conversation-permissions,device-approvals}.test.tsx apps/web/test/device-network-save.test.ts`. Expect obsolete editor or payload.
- [ ] Show super admin sources and per-leaf locks, send only edited unlocked values. Distinguish follow from deny for org admins. Show members owner versus ownerless scope, applied access, pending change and unavailable provider. Keep CPU, memory, owner switches, Browser cards and machine details. Drop obsolete security controls, layer labels and device action links. Fix open_network_refused guidance in both locales. Preserve Local Agents and genuine cloud cleanup copy.
- [ ] Invalidate affected admin, org, security, device list/detail, conversation permission and picker preview queries after success, respecting org boundaries. Verify refetch after cross-page saves and no optimistic widening. Update shared test fixtures, catalog examples and skeletons. Use design templates only.
- [ ] Repeat for PASS and run `pnpm check:web-ui && pnpm check:i18n && pnpm check:web-api-parity`.
- [ ] Commit `feat: show effective device access and scoped network controls`.

### Task 9. Prove the joint switch and regression boundaries

**Files** — T/config/permission-config-activation.dual.test.ts, T/sandbox/{platform-revocation-e2e,approval-only-profiles.dual}.test.ts, T/device-access/loopback-grants.dual.test.ts, T/devices/{grant-lifecycle,directory-cutover}.container.test.ts, T/infra/config.test.ts, docs/development.md and a release changeset under .changeset for affected published packages.

**Interfaces** — Exercise T2–8 through real startup, settings writes, worker delivery and replica B admission. No production test switches.

- [ ] Add two-replica barriers around admission, commit, remote reply and outbox ack. Test org PATCH, PG PUT and reload independently. Start with a nonempty old allowlist, change hosts without changing mode, then mix removal and addition. Include an unaffected org and owner on the same deployment. Pause after taking the old snapshot, race a second admin edit, and prove the next writer compares against the first committed result.

```ts
expect(dispatchesAfterWithdrawal).toHaveLength(0)
expect(acknowledgedStops).toEqual(affectedTags)
expect(unaffectedOwnerAfter).toEqual(unaffectedOwnerBefore)
expect(futureOrg.effectiveNetwork).toEqual({mode:"allowlist",hosts:[]})
expect(replayedConversionCount).toBe(1)
```

- [ ] Run `pnpm exec vitest run packages/kernel/test/{config/permission-config-activation.dual,sandbox/platform-revocation-e2e,sandbox/approval-only-profiles.dual,device-access/loopback-grants.dual,devices/grant-lifecycle.container,devices/directory-cutover.container,infra/config}.test.ts`. First omit a reconciliation delivery in the fixture and confirm pending evidence blocks reuse and the convergence assertion fails.
- [ ] Restore delivery through the real worker. Assert B refuses stale work after A commits even before notification. Check PG changes while fingerprints match, background cancellation through exact evidence, widening consent reset, rollback, duplicate deliveries and eventual convergence. Create the future org before any intentional opening. Repeat with every pre-existing org overridden.
- [ ] Pin #1427 with two conversations sharing one service, wrong/ungranted port, localhost, 127.0.0.1 and [::1], independent private access, expiry, refusal, withdrawal closing connections before ack and ports-only context preservation. Keep viewer and site checks separate. Exercise D1 dated page rollback/replay, epoch-only versus revoking publication, signed owner revision, enrollment, withdrawal, exact stop debt and independent approval/port/lease clocks.
- [ ] Document the offline prerequisite and forward-only recovery in development notes. Record frozen inputs, writer fence and drain proof, verified stage or v4 hash, durable debt and convergence before reopening. Retry a verified pending stage with the new startup. On integrity failure or missing publication with authority, keep the fence and investigate without reseeding or refreshing a digest. On committed mismatch align sources or deliberately activate from current v4. No silent opening, new release mechanism or D1 contraction. Add the changeset.
- [ ] Repeat for PASS. Run all focused commands above, `pnpm check:migrations && pnpm check:org-filter && pnpm verify --fast` and `pnpm exec vitest run packages/kernel/test/config packages/kernel/test/sandbox packages/kernel/test/device-access packages/kernel/test/devices`. Require green checks and inspect the diff for old fixtures, A regressions, unrelated SQL or SDK changes. Record independent migration, trust-boundary and multi-replica reviews before release.
- [ ] Commit `test: verify device policy cutover across replicas`.
