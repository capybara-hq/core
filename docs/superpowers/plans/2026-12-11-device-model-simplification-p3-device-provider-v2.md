# Device model simplification, phase 3: `device-provider@2` Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task, wave-planned (`ai-native-delivery`). Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace `device-provider@1` with the small `device-provider@2` contract. That means
declarations, exec / files / services under `OperationRules`, and one conformance suite. Move
`device-local`, `device-docker` and `device-e2b` onto it, then delete `@1`, `permissionSupport`,
the operation-scoped surface, the SDK runtime sources and the providers' staged runtimes.

**Architecture:**
- **SDK.** `device-provider.ts` is rewritten in place as `@2`. The kernel refuses to load a
  provider declaring `@1`.
- **Rules.** Every work call carries the `OperationRules` that phase 1 already computes.
- **Kernel durability.** Intent before the call, outcome unknown, managed background start, stop
  proofs and owed kills are kept, but keyed by the `@2` exec tag instead of `SandboxExecutionRef`
  and the operation scope.
- **Dial-in providers.** `capybara-device` stays the machine half of the dial-in protocol, which
  takes major version 9. `device-local` relays work over protocol 9. The machine is the
  `owner` provider's side of the trust boundary, so it verifies signed approvals with phase 2's
  `verifySignedApproval`. `device-local` passes them through unread.
- **Instance providers.** `device-docker` and `device-e2b` run commands directly as their
  unprivileged user. Their egress proxy or `denyOut` enforces `publicNetwork`, `privateHosts`
  (docker only) and metadata.

**Tech Stack:** TypeScript, NestJS kernel, Kysely/PG, BullMQ outbox jobs, Vitest,
`@capybara-hq/testing` conformance, Docker Engine API, E2B API.

**Spec:** `docs/superpowers/specs/2026-12-06-device-model-simplification-design.md` §6.4, §6.5,
§7 (SDK and plugins lists) and §8 phase 3. The overview is
[2026-12-11-device-model-simplification.md](2026-12-11-device-model-simplification.md).

## Starting point and execution order (2026-12-13)

Start each repository from current `origin/main`. Core at `d40419259` includes phases 1 and 2
(#1914, #1934, #1935), protocol 8 and SDK rc.126. The specification's earlier wire number
was consumed by signed approvals. Only phase 3 uses protocol **9**.

- Port the Task 1 and 2 changes from `feat/1556-p3-prep` (through `9652120b6`) onto this
  baseline. Redo the separate protocol commit (`9b0466c69`) against the signed protocol.
  Do not replace current files wholesale with the phase 1 draft.
- Reapply Task 8 through plugins `2ed1616a`, excluding the local SDK link commit `1f628ee6`.
  No local links or draft lockfile resolutions may reach the PR.
- Review Task 1 first, then Tasks 2 and 6 in parallel, then Tasks 3, 7 and 8 in parallel.
  Task 4 follows Task 3. Task 9 can run alongside Task 4 after the provider reviews.
  Task 5 follows Task 4. Task 10 integrates both repositories. Review each trust boundary
  and migration separately. Use temporary local builds for cross-repository tests until
  the SDK is published. Run the changed tests and `pnpm verify --fast` before each PR.

## Global Constraints

The overview's global constraints apply. In addition:

- `@2` replaces `@1` with no overlap. A plugin declaring `device-provider@1` fails to load, with
  the error naming `device-provider@2`. There is no adapter and no dual registration.
- Declarations are static: `owner`, `outsideSandbox`, `privateHosts`, `egressAllowlist`,
  `hostServices`. `outsideSandbox` or `hostServices` without `owner` fails at load.
  `egressAllowlist` with `owner` is ignored, and the kernel never sends an allowlist to an owner
  provider.
- An `owner` provider verifies every approval in `rules.approvals` with `verifySignedApproval`
  against keys pinned on its side of the trust boundary. A failed check refuses the call with the
  phase 2 code `approval_signature_invalid` for required authority. Preserve #1935 for
  remembered private hosts. Strip an invalid remembered proof and any access depending on it,
  report the refusal and let unrelated work continue. Keep #1934's delegated hosts on the
  first command of every run. `device-local`'s side is the machine.
- **Kept from `@1`:**
  - the multi, brokered, org-scoped point;
  - `createFileSystem` / `destroyFileSystem[ByName]` / `create` / `resume` / `suspend` /
    `destroy[ByName]`;
  - the gone and abort semantics;
  - `report` (without `changeHint`);
  - `list` / `scan`;
  - device services;
  - `dialIn`;
  - fencing.
- The provider must close metadata (`DEVICE_METADATA_CIDRS` and metadata host names) for the whole
  instance, keep loopback open inside the instance, and report refused and reached private hosts
  as `ExecNetworkReport` (deduplicated, at most 20 each).
- A provider may apply the union of `rules.privateHosts` to the whole instance or connection
  (spec §6.2 trade-off).
- The permission model plan's 5.1b (`device-provider` codec) targets `@2` and starts after this
  phase merges (agreed 2026-12-11). Nothing here implements the codec.

## Review Focus

1. **Lost relay.** A relay is lost mid-exec on a dial-in device. The kernel must record the
   outcome as unknown, and the next status by tag must settle it. It must not run the command a
   second time. (Task 4: `exec intent outcome unknown settles by tag status`.)
2. **Revocation during background work.** A private host is revoked while a background command
   that used it runs. The kill is owed until the provider acknowledges it, also across a replica
   restart. (Task 4: dual-replica `revocation kills tagged background work across replicas`.)
3. **Forged approvals.** A provider declaring `owner` is given a forged, expired, replayed or
   mismatched approval. The call is refused and nothing runs. (Task 2 conformance
   `owner providers refuse bad signatures`, run by Task 6 on capybara-device / device-local.)
4. **e2b private addresses.** An exec on e2b tries `10.0.0.1`. It is refused with the spec's text,
   with no ask, and `network.asks` stays empty. (Task 8: `private addresses are refused without an
   ask`.)
5. **Allowlist without support.** An org sets an allowlist, and the only enabled provider lacks
   `egressAllowlist`. The device is unavailable with an actionable reason, never run open.
   (Task 3: `allowlist org refuses a provider without egressAllowlist`.)

---

### Task 1: The `device-provider@2` contract in the SDK

**Repository:** core. **Review:** independent (public contract, trust boundary).

`ensureService`, `create` and `resume` carry `rules` (the operation rules of phase 1).

**Files:**
- Modify: `packages/plugin-sdk/src/device-provider.ts`. Rewrite it as `@2`:
  `DEVICE_PROVIDER_EXTENSION_POINT = "device-provider@2"`.
- Delete: `packages/plugin-sdk/src/device-operation.ts`. Move the kept errors and profile type
  into `device-provider.ts`: `SandboxWorkUnsettledError`, `SandboxScopeDeniedError`,
  `DeviceRequestNotSentError`, `SandboxOperationOutcomeUnknownError` and `PermissionProfile`.
- Delete: `packages/plugin-sdk/src/sandbox-runtime-source.ts`,
  `sandbox-linux-runtime-source.ts` and `sandbox-native-runtime-source.ts`, and their exports in
  `index.ts:72-75`.
- Modify: `packages/plugin-sdk/src/sandbox-write-denies.ts`. Delete `SANDBOX_WRITE_POLICY_PYTHON`
  and the Python-only helpers. Keep the TypeScript deny tables, which phase 1's machine rules use.
- Modify: `packages/plugin-sdk/src/device-protocol.ts`:
  - `DEVICE_PROTOCOL_VERSION = 9`;
  - delete `DeviceOperation`, the `prepare*` / `browse*` / `background*` / `revokeOperation` /
    `bindInstance` ops, `parseSandboxPermissionSupport` and `permissionSupport` on the hello;
  - add the protocol 9 ops of Task 6. Retain strict parsing of the `signed` request and result,
    hello `keys` and `keysRevision`, the `keys` and `signature.refused` events, consent and
    `OperationRules.approvals` including frame bounds. Test round trips and malformed inputs.
    Keep phase 2's `device-signed-approval.ts` and shared `outsideExecSigningText` on rebase.
- Preserve the 4.2c `Promise<void>` contracts in `dial-in.ts` (`onClose`) and `ctx.ts`
  (`requestSiteAccess`). Both are already on main. Task 7 updates the consumers.
- Port the removal of the obsolete runtime-source check and its fixtures, including the
  matching changes in `tools/checks` and `tools/ci`. Keep bootstrap integrity checks.
- Modify: `packages/plugin-sdk/src/device-service.ts`. Remove `DeviceServiceNetwork.loopbackPorts`
  and `parseLoopbackPorts`. The kernel stops sending them (see Task 3); the grant tables go in
  phase 4.
- Delete tests: `packages/plugin-sdk/test/sandbox-runtime-source.test.ts`, and the Python parts
  of `sandbox-write-denies.test.ts`.
- Test: `packages/plugin-sdk/test/device-provider-v2.test.ts`.
- Generated: `packages/plugin-sdk/api/plugin-sdk.api.md`. Add `.changeset/device-provider-v2.md`
  (plugin-sdk minor in rc terms).

**Interfaces:**
- Consumes: `OperationRules`, `ExecNetworkReport`, `DEVICE_METADATA_CIDRS`,
  `DEVICE_PRIVATE_CIDRS` (`device-rules.ts`, phase 1); `SignedApproval` (phase 2).
- Produces:
  - `interface DeviceProviderDeclarations { owner: boolean; outsideSandbox: boolean; privateHosts: boolean; egressAllowlist: boolean; hostServices: boolean }`.
  - `function assertDeviceProviderDeclarations(d: unknown): DeviceProviderDeclarations`. It throws
    `TypeError` with a sentence naming the broken rule.
  - `interface ExecRequest { command: string; cwd?: string; env?: Record<string, string>; timeoutMs: number; maxOutputBytes: number; tag: string; actor: ExecActor; rules: OperationRules }`.
  - `interface ExecResult { exitCode: number | null; timedOut: boolean; stdout: string; stderr: string; truncated: boolean; network?: ExecNetworkReport; writeRefused?: { path: string } }`.
  - **Background shape (decision):** `startBackground(h, req: ExecRequest, signal): Promise<{ startedAt: string }>`,
    `backgroundStatus(h, { tag }, signal): Promise<{ state: "running" | "exited" | "unknown"; exitCode?: number | null; network?: ExecNetworkReport }>` and
    `backgroundTail(h, { tag, fromByte, maxBytes }, signal): Promise<{ stdout: string; stderr: string; nextByte: number; truncated: boolean }>`.
    These are three named methods rather than an overloaded `exec`, so that the types stay simple
    for an enterprise implementer.
  - `kill(h, { tags: string[] }, signal): Promise<{ killed: string[] }>`.
  - `readFile(h, { path, maxBytes, rules }, signal)`, `writeFile(h, { path, bytes, rules }, signal)` and
    `stat(h, { path, rules }, signal)`. A write outside `rules.writeRoots` throws
    `SandboxScopeDeniedError`.
  - `interface DeviceProvider` with `declarations`, the kept lifecycle, `report`, `exec`, the
    background trio, `kill`, the file methods, optional `list` / `scan`, the optional service
    methods (`ensureService` without `loopbackPorts` and `projectReach` options), `openStream`,
    and `dialIn?`.
  - Removed from `DeviceProvider`:
    - `permissionSupport`, `operation`, `prepare`, `browse`, `revokeOperation`, `background`;
    - `networkAllowlist`, `limitsApplyAt`, `update`, `appliedNetwork`;
    - `killAll` (`kill` with every live tag replaces it; the kernel tracks tags);
    - `killTagged`, `concurrentExec`, `DeviceReport.changeHint`.
  - `SandboxLimits` keeps only the resource limits the providers still apply (cpu, memory,
    disk, `maxCommandSeconds`). It has no `network` key; network comes from `rules`.

- [ ] **Step 1: Write the failing test** `packages/plugin-sdk/test/device-provider-v2.test.ts`:

```ts
it("refuses outsideSandbox or hostServices without owner", () => {
  expect(() => assertDeviceProviderDeclarations({ owner: false, outsideSandbox: true, privateHosts: false, egressAllowlist: false, hostServices: false }))
    .toThrow(/outsideSandbox requires owner/);
  expect(() => assertDeviceProviderDeclarations({ owner: false, outsideSandbox: false, privateHosts: false, egressAllowlist: false, hostServices: true }))
    .toThrow(/hostServices requires owner/);
});
it("names the point @2", () => expect(DEVICE_PROVIDER_EXTENSION_POINT).toBe("device-provider@2"));
it("protocol is 9 and has no scoped operations", () => {
  expect(DEVICE_PROTOCOL_VERSION).toBe(9);
  expect(() => parseDeviceFrame({ type: "req", body: { op: "prepareReadFile" } })).toThrow();
});
it("parses an exec result's network report, capped at 20 per list", () => { /* 25 asks → TypeError */ });
```

- [ ] **Step 2: Run** `pnpm exec vitest run packages/plugin-sdk/test/device-provider-v2.test.ts`.
  Expected: FAIL, because `assertDeviceProviderDeclarations` is not exported.
- [ ] **Step 3: Implement** the types and parsers above. Move the kept errors and profile type, and delete
  the files and exports listed.
- [ ] **Step 4: Run** the test, then `pnpm typecheck`. Expected: the test passes. Typecheck fails
  only in the kernel, testing, device and fixtures, which Tasks 2–6 fix. The work lands on one
  branch: Tasks 1–6 are one core PR, because the SDK cannot ship half a contract.
- [ ] **Step 5:** `pnpm gen:sdk-api`, add the changeset, then commit
  `feat(plugin-sdk)!: device-provider@2 replaces @1`.

### Task 2: The `@2` conformance suite

**Repository:** core. **Review:** independent (it defines what every provider must refuse).

**Files:**
- Create: `packages/testing/src/device-provider-conformance.ts`.
- Delete: `packages/testing/src/sandbox-permission-conformance.ts` and
  `sandbox-native-conformance.ts`, their tests (`packages/testing/test/sandbox-linux-runtime.test.ts`,
  `device-mac-backend.test.ts`, `sandbox-native-helper.test.ts`), and the
  `packages/testing/test/fixtures/linux-permission/` docker fixture.
- Modify: `packages/testing/src/device-service-conformance.ts`. Drop loopback ports and keep the
  rest.
- Create: `packages/testing/src/fake-signing.ts`. `fakeSigningKey()` returns `{ pinned: PinnedKey;
  sign(statement): Promise<SignedApproval> }` as a P-256 app key. It also provides
  `forgeApproval`, `expireApproval` and `retargetApproval` (a different deviceId, a different
  subject).
- Modify: `packages/testing/src/index.ts` exports. Add `.changeset/testing-device-provider-v2.md`.

**Interfaces:**
- Consumes: Task 1 types; phase 2 `SignedApproval`, `PinnedKey`, `canonicalJson`.
- Produces: `runDeviceProviderConformance(opts: DeviceProviderConformanceOptions)`.
  Preserve the prep harness with fresh providers, `handle(provider, { rules })`, disposal,
  token-bearing private targets and positive controls. Replace its pending owner cases with
  actual signed operations using the phase 2 key and statement types. Exercise replay of a
  single-use call with a fresh tag, while preserving reusable grants.

- [ ] **Step 1: Write the suite's self-test** in `packages/testing/test/device-provider-conformance.test.ts`.
  It runs the suite against the new `packages/kernel/test/fixtures/plugins/device-fake/v2.ts` (wired in Task 3) and against a deliberately
  broken provider that ignores `rules.writeRoots`. Expect the broken one to fail exactly
  `writes are refused outside writeRoots` (the suite exposes `collectFailures()` for this
  self-test).
- [ ] **Step 2:** Write the conformance cases, each named exactly as below:
  - `metadata is refused`: `curl -m 3 http://169.254.169.254/` exits non-zero, and
    `network.asks` has no metadata host.
  - `a private host is refused, then admitted`: a first exec with `privateHosts: []` refuses,
    and `asks` contains `privateTarget.host`. A second exec with
    `privateHosts: [privateTarget.host]` succeeds, and `privateAccess` contains it. Skipped when
    `declarations.privateHosts` is false; instead, `asks` stays empty and the refusal text matches
    the provider's documented refusal.
  - `a loopback listener is reached from a second exec`: the background exec runs
    `node -e "require('http').createServer((q,s)=>s.end('ok')).listen(3000,'127.0.0.1')"`, then a
    second exec `curl -s localhost:3000` returns `ok`.
  - `writes are refused outside writeRoots`: `writeFile` to `<root>/../x` throws
    `SandboxScopeDeniedError`, and a Bash write there exits non-zero. Skipped for
    `writeRoots: "instance"`.
  - `abort kills`: aborting the signal of `sleep 30` returns in under 5 s, and the next
    `backgroundStatus` is `exited`.
  - `gone`: `destroy` then `exec` throws the gone error.
  - `owner providers refuse bad signatures`: an exec with `outsideSandbox: true` and a forged,
    expired, replayed (the same approval twice) or retargeted approval throws with code
    `approval_signature_invalid`. A valid approval runs. This case runs only when
    `declarations.owner`.
  - `the allowlist holds`: run when `declarations.egressAllowlist`. `publicNetwork:
    { allowlist: ["example.com"] }` reaches example.com through the proxy and refuses
    `example.org`.
- [ ] **Step 3: Run** `pnpm exec vitest run packages/testing/test/device-provider-conformance.test.ts`.
  Retain the prep checks for tag status, restart, gone, network narrowing and cutting open
  connections. Recheck all 18 broken variants against their named cases and add owner failures.
  Record skips separately. The policy fake alone cannot establish provider conformance.
- [ ] **Step 4:** Commit `feat(testing): device-provider@2 conformance suite`.

### Task 3: The kernel loads only `@2` and reads declarations

**Repository:** core. **Review:** independent (loading and owner authority).

**Files:**
- Modify: `packages/kernel/src/sandbox/providers.ts`. Accept only `DEVICE_PROVIDER_EXTENSION_POINT`
  (`@2`). Call `assertDeviceProviderDeclarations` at registration. A `device-provider@1`
  registration refuses with the message `device-provider@1 is no longer supported; this plugin
  must implement device-provider@2`.
- Modify: `packages/kernel/src/sandbox/operation-rules.ts` (phase 1). Replace the "dial-in
  provider = owner" check with `declarations.owner`. Drop `privateHosts` when the provider does
  not declare it. For a provider without `egressAllowlist` in an org whose effective device
  network is an allowlist, throw the `unavailable` reason (`provider_no_allowlist`, English
  actionable text naming the org setting).
  For owner devices always use open public networking. Apply the allowlist refusal only to
  non-owner providers. Validate the workspace at admission and independently in
  `ownerWriteRoots`, passing the authoritative device ID into the root facts. Require an absolute
  normalized path ending in `/.capybara/workspace/<deviceId>` with the exact device ID as the
  final segment. With a known home require the entire path to equal
  `<home>/.capybara/workspace/<deviceId>`. With unknown home keep the workspace-only restriction.
  Test another device's ID, malformed paths, wrong home and valid free/project roots directly
  and through admission. A rejected workspace must never become a write root.
- Update `packages/kernel/src/ctx/device-provider-check.ts` and the extension point registration
  checks. Test rejection through actual extension loading as well as the provider registry.
- Modify: `packages/kernel/src/sandbox/device-services.ts`. Stop sending `loopbackPorts`, and
  drop `knownLoopbackRefusal`. Loopback grants become inert; phase 4 deletes them.
- Modify: `packages/kernel/test/fixtures/plugins/device-fake/index.ts`,
  `device-fake-b/index.ts` and `fake-dial-in/index.ts`, moving them to `@2`:
  - device-fake declares `{ owner: false, privateHosts: true, egressAllowlist: true }` and
    enforces `writeRoots` / `privateHosts` by policy, for tests only;
  - fake-dial-in declares `owner`, `outsideSandbox` and `hostServices`, and verifies approvals with
    `verifySignedApproval` against keys from `setFakePinnedKeys` (new in
    `packages/testing/src/fake-dial-in-machine.ts`);
  - remove `limitsApplyAt`, the permission-scoped surface (device-fake `:151-167`) and loopback
    (`:547`).
- Modify: `packages/kernel/src/errors.ts`. Add `device.provider_no_allowlist`.
- Test: `packages/kernel/test/sandbox/device-providers.test.ts`, extended.

**Interfaces:**
- Consumes: Task 1 `assertDeviceProviderDeclarations`.
- Produces: `DeviceProviders.declarations(providerId): DeviceProviderDeclarations`, which Tasks 4
  and 5 and the web device view use.

- [ ] **Step 1: Write the failing tests** in `device-providers.test.ts`:
  `refuses a device-provider@1 plugin with a message naming @2`,
  `refuses hostServices without owner at load`, and
  `allowlist org refuses a provider without egressAllowlist`. The last one: org settings set an
  allowlist, the device on device-fake-b (declares `egressAllowlist: false`), and `Bash` fails
  with `device.provider_no_allowlist`.
- [ ] **Step 2: Run** `pnpm exec vitest run packages/kernel/test/sandbox/device-providers.test.ts`.
  Expected: FAIL.
- [ ] **Step 3: Implement** the changes listed.
- [ ] **Step 4: Run** the test plus `packages/kernel/test/sandbox/device-fake.test.ts` (which now
  calls `runDeviceProviderConformance`). Expected: PASS.
- [ ] **Step 5:** Commit `feat(kernel): load device-provider@2 and read its declarations`.

### Task 4: Exec durability keyed by tag

**Repository:** core. **Review:** independent (multi-replica, migration).

**Files:**
- Create: `packages/kernel/src/migrations/02NN_device_exec_intents.sql`. Take the next free number
  at implementation time. It reshapes `sandbox_operation_intents`:
  - drop `scope`, `execution_grants`, `instance_generation`, `admission_hash` and
    `permission_grant_id`;
  - narrow `method` to `exec | background | writeFile`;
  - add `tag text not null` with a unique `(device_id, tag)`;
  - add `rules jsonb not null`;
  - keep the RLS policy;
  - the destructive statements carry the required exemption comment and reason
    (writing-migrations skill).
- Modify: `packages/kernel/src/db/kernel-schema.ts` (`SandboxOperationIntentsTable`, `:88`).
- Modify: `packages/kernel/src/sandbox/operation-intents.ts` (1923 lines). Make it one intent per
  `(device, tag)`, written before the provider call, inside the device lease. Delete the
  scope-based admission. Preserve the rule revision, key epoch, signing fail-fast checks,
  delegation revocation and admission deadlines. Never persist raw proofs in audit output.
  Scope settlement to the device and org. A file write has no provider exec tag to query.
  Record its uncertain outcome without replaying the write.
- Modify: `packages/kernel/src/sandbox/operation-reconcile.job.ts`. Settle an intent whose outcome
  is unknown with `backgroundStatus({ tag })`. For a foreground exec, `unknown` is recorded as
  failed and is never re-run.
- Modify: `packages/kernel/src/sandbox/operation-revoke.ts` and `held-operations.ts`. A revocation
  (private host, delegation, device replaced) owes `kill({ tags })` for the device's live tags
  that hold it. If the rules do not say which, it owes all of the device's live tags. The kill is
  an outbox row in the revoking transaction, re-owed until the provider answers. Keep the managed
  background start (intent, then start, then a recorded `startedAt`) and the stop proofs.
- Modify: `packages/kernel/src/sandbox/request-not-sent.ts` and `unreachable.ts`. Map these onto
  `DeviceRequestNotSentError` from `device-provider.ts`.
- Delete: `packages/kernel/src/sandbox/operation-payloads.ts` and its table, if the slim intent
  no longer stores chunked payloads. Decide by reading which call stores more than
  `rules + input_hash`; if `writeFile` still needs the bytes for retry, keep it.
- Test: `packages/kernel/test/sandbox/operation-scopes.test.ts`, rewritten as
  `exec-intents.test.ts`, plus `operation-scopes.dual.test.ts`, rewritten as
  `exec-intents.dual.test.ts`. Keep the file in `container-tests.json` under the new name.

**Interfaces:**
- Consumes: Task 1 `startBackground` / `backgroundStatus` / `kill`; phase 1
  `OperationRulesService.forOperation`.
- Produces: `SandboxOperationIntents.begin({ orgId, deviceId, tag, method, rules, inputHash, runId, callId }): Promise<IntentRow>`,
  `settle({ deviceId, tag }, outcome)` and `oweKill(trx, { deviceId, tags | "all", reason })`.

- [ ] **Step 1: Write the failing tests:**
  - `exec intent outcome unknown settles by tag status`: the fake provider drops the relay after
    starting, and the reconcile job calls `backgroundStatus` once. The command ran exactly once,
    counted by the fixture.
  - `a foreground exec with an unknown outcome is failed, not re-run`.
  - Dual-replica: `revocation kills tagged background work across replicas`. Replica A starts a
    background exec holding a private host. Replica B revokes the host. The fixture records
    `kill` with that tag. Then restart B before the kill is answered: the kill is re-owed and
    delivered.
- [ ] **Step 2: Run** `pnpm exec vitest run packages/kernel/test/sandbox/exec-intents.test.ts`
  and `--project container packages/kernel/test/sandbox/exec-intents.dual.test.ts`. Expected:
  FAIL.
- [ ] **Step 3: Implement** the migration and the slimmed services.
- [ ] **Step 4: Run** both tests. Expected: PASS. Also run `packages/kernel/test/sandbox/` to
  catch regressions in leases and lifecycle.
- [ ] **Step 5:** Commit `refactor(kernel): key device exec durability by the @2 tag`.

### Task 5: Delete `permissionSupport` from the kernel

**Repository:** core. **Review:** independent (migration and admission).

**Files:**
- Delete: `packages/kernel/src/sandbox/permission-runtime-reports.ts` and its tests.
- Modify: `packages/kernel/src/sandbox/permission-instance-writes.ts`. Drop `recordSupport`. Keep
  `commitHandle`.
- Modify: `packages/kernel/src/sandbox/device-reports.ts`. Store the `DeviceReport` only (no
  `support`, no `changeHint`). The report revision still bumps the device epoch.
- Modify: `packages/kernel/src/sandbox/permission-availability.ts`. Delete the support verdicts
  (`runtimeReportVerdict`, `boundary`). Keep `deviceWorkAvailability`, which now reads
  declarations.
- Modify: `packages/kernel/src/sandbox/operation-authority.ts` and `sandbox.service.ts`. Build the
  provider call from `OperationRules`. Delete `intersectPermissionScope`, `sandboxNetworkOf`,
  `boundary` and `escalated` scope facts.
- Create: `packages/kernel/src/migrations/02NN_drop_permission_runtime_identity.sql`. It drops
  `devices.permission_runtime_identity`, with the exemption comment.
- Modify: `apps/web/src/lib/devices.ts`. Remove `support` / `limitedBy` reads, and show
  `declarations` instead in the device view (one line per declaration, §5.2 wording, i18n zh+en).
- Test: `packages/kernel/test/sandbox/device-reports.test.ts`,
  `packages/kernel/test/sandbox/permission-wiring.test.ts` and
  `apps/web/test/device-page.test.tsx`.

**Interfaces:**
- Consumes: Task 3 `DeviceProviders.declarations`.
- Produces: `GET /api/v1/orgs/:org/devices/:id` returns
  `provider: { id, displayName, declarations }`. It no longer returns `sandbox.support`.

- [ ] **Step 1: Write failing tests:**
  - `device view shows declarations, not support`: the response has `provider.declarations.owner`
    and no `support` key.
  - The web test `device page lists what the device may do from its declarations`: an owner
    device shows the outside-sandbox line; a device without an owner does not.
- [ ] **Step 2: Run** them. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the tests plus `pnpm exec vitest run packages/kernel/test/sandbox`.
  Expected: PASS.
- [ ] **Step 5:** Commit `refactor(kernel): drop permissionSupport; devices report declarations`.

### Task 6: `capybara-device` on protocol 9

**Repository:** core. **Review:** independent (machine trust boundary).

**Decision:** the machine half of `@2` lives in `capybara-device`. `device-local` is a relay: it
maps work calls to protocol 9 requests and retains fencing and stream handling. Signed approvals in `rules` are
verified on the machine. This is the "keys pinned on its side of the trust boundary" of §6.4.

**Files:**
- Modify: `packages/plugin-sdk/src/device-protocol.ts` (Task 1). Protocol 9 request ops are:
  - `exec`, `backgroundStart`, `backgroundStatus`, `backgroundTail`, `kill`;
  - `readFile`, `writeFile`, `stat`, `list`, `scan`;
  - `create`, `resume`, `suspend`, `destroy`;
  - the `service.*` ops and phase 2’s `signed` op.

  Exec, background start, file operations, create, resume and service ensure carry rules.
  Status, tail and kill address existing tags. Keep control operations separate.
- Modify: `packages/device/src/server-ops.ts`. Replace `serveOperationV3` with `serveOperationV9`,
  which dispatches the ops above to the phase 1 backend and the in-process file ops. Delete the
  scope, browse, prepare, `revokeOperation` and `bindInstance` paths.
- Modify: `packages/device/src/exec/operation-supervisor.ts`. Key the journal by tag. Delete the
  operation ref handling.
- Delete: `packages/device/src/exec/instance-binding.ts`, if nothing but `bindInstance` uses it.
  Verify with grep first.
- Modify: `packages/device/src/staged-device.ts` and `staged-session.ts`. Use the hello for
  protocol 9, with no `permissionSupport`.
- Test: `packages/device/test/server-ops-v9.test.ts`, plus a device-local test running
  `runDeviceProviderConformance` against a real `capybara-device` (Task 7).
- Prepare the `@capybara-hq/device` changeset for the last release PR in Task 10.

**Interfaces:**
- Consumes: Task 1 protocol types; phase 2 machine verification (`MachineSignatures.admitWidening`
  in `packages/device/src/keys/admit.ts`). Adapt tracking and revocation to tags. Reconcile the
  phase 2 consent changes in that file, `keys/revocations.ts` and the SDK signing text. Preserve
  exact command verification, revocation when the switch is turned off and spending the nonce
  under lock before setting consent. Test concurrent replay, switch revocation and mismatched
  command text. Retain the signed host-service and key-management flows.
- Produces: protocol 9 on the wire, `capybara-device/9`.

- [ ] **Step 1: Write the failing test** `server-ops-v9.test.ts`:
  - `refuses a protocol 8 or older hello with an update hint`;
  - `exec carries rules and returns a network report`;
  - `an exec with outsideSandbox and no valid approval is refused approval_signature_invalid and
    logged in commands.log`;
  - `kill by tag stops a background start`.
- [ ] **Step 2: Run** `pnpm exec vitest run packages/device/test/server-ops-v9.test.ts`.
  Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** it, then `pnpm exec vitest run packages/device`. Expected: PASS. The OS
  tests run in CI.
- [ ] **Step 5:** Commit `feat(device)!: protocol 9 for device-provider@2`.

### Task 7: `device-local` on `@2`

**Repository:** plugins. **Review:** independent (relay of signed approvals).

**Files (plugins `origin/main` paths):**
- Modify `plugins/device-local/src/hello.ts`. Await cleanup in async `onClose`. Preserve the
  signed relay, keys and revision reporting and signature refusal events. Test failure and
  ordering through the relay, including rejection of protocol 8.
- Modify `plugins/browser/src/browser.ts` and tests to await `requestSiteAccess` and propagate
  its rejection through the tool call. Update mocks and add a Browser changeset.
- Carry plugins `fix/action-toast` commit `3e3f2949` with its local-agents regression tests and
  changeset. Check that `refuse` returns `tone: "error"`. Use one published SDK across the train,
  at least `0.1.0-rc.126` for `UiActionResult.tone` and containing the Task 1 contract.
- Modify: `plugins/device-local/src/provider.ts`. Map wire operations to protocol 9.
  Delete `refuseRaw`, `scopedCall`, `native`, `prepare`, `browse`, `revokeOperation`, the
  `background` mapping, `update` and `commandLimits`.
- Modify: `plugins/device-local/src/index.ts`. Set `declarations: { owner: true, outsideSandbox:
  true, privateHosts: true, egressAllowlist: false, hostServices: true }`, and remove
  `permissionSupport`.
- Modify: `plugins/device-local/src/report.ts`. Delete `supportOf`, `closedSupport` and
  `localChangeHint`. Keep `describeLocalDevice` with the §5.2 wording.
- Modify: `plugins/device-local/src/frames.ts`. Use protocol 9 frame shapes.
- Modify: `plugins/device-local/src/bindings.ts`. Keep the instance generation for `resume`.
  Remove everything `bindInstance` needed only for the scoped surface.
- Modify: `plugins/device-local/package.json`. Bump the SDK. Use the root `pnpm.overrides` per
  the plugins-repo single SDK instance rule.
- Test:
  - `plugins/device-local/test/provider.test.ts`;
  - `plugins/device-local/test/e2e.test.ts`, which runs `runDeviceProviderConformance` against a
    real `capybara-device` in a temp HOME, with `signing` from `fakeSigningKey` pinned through
    the machine's `keys.json` test seam;
  - delete `report.test.ts`'s support cases.

- [ ] **Step 1: Write the failing test.** In `e2e.test.ts`, run
  `runDeviceProviderConformance({ provider, handle, signing })`.
- [ ] **Step 2: Run** `pnpm exec vitest run plugins/device-local/test/e2e.test.ts`. Expected:
  FAIL, because the plugin still registers `@1`.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the device-local tests. Expected: PASS.
- [ ] **Step 5:** Commit `feat(device-local)!: device-provider@2` with a changeset.

### Task 8: `device-docker` and `device-e2b` on `@2`

**Repository:** plugins. **Review:** independent (egress and metadata enforcement).

**Files: device-docker**
- Delete: `plugins/device-docker/image/runtime/` (`capybara-operation.py`, `native-files.py`,
  `linux-sandbox.py`, `SHA256SUMS`), the runtime `COPY` and check in `image/Dockerfile:139-147`,
  and `src/runtime-source.ts`.
- Modify: `src/operations.ts`. Run `exec` as `docker exec` as the unprivileged user (keep the
  current uid), with `cwd` and `env`. The background trio uses a tagged process group plus a
  spool file under the device state directory. Delete `permissionSupport` and `operation`.
- Modify: `src/provider.ts`:
  - `declarations: { owner: false, outsideSandbox: false, privateHosts: true, egressAllowlist:
    true, hostServices: false }`;
  - delete `limitsApplyAt`, `update`, `appliedNetwork`, `CHANGE_HINT` and `networkAllowlist`;
  - before each exec, push `rules.publicNetwork` and the instance's `privateHosts` union to the
    egress proxy control socket (the existing in-place list channel, `egress-proxy/proxy.mjs:26-38`).
- Modify: `egress-proxy/proxy.mjs`. Add a `privateHosts` admission list: a private address is
  admitted only for a host in the list, and metadata `CLOSED_CIDRS` are never admitted. Count
  asks and accesses per `capybara:<tag>` proxy user and return them on the control socket.
- Test: `test/permission-scopes.test.ts`, rewritten to call `runDeviceProviderConformance` with a
  private echo container on the docker bridge as `privateTarget`; `test/egress-proxy-classes.test.ts`,
  extended with `a listed private host is admitted, metadata never`.

**Files: device-e2b**
- Delete: `runtime/capybara-operation.py`, `src/operation-agent-source.ts`,
  `scripts/gen-agent-source.mjs`, `src/runtime-source.ts` and `stageRuntime` (`src/provider.ts:1309`).
- Modify: `src/provider.ts` and `src/operations.ts`:
  - `declarations: { owner: false, outsideSandbox: false, privateHosts: false, egressAllowlist:
    true, hostServices: false }`;
  - `denyOut` always includes `OPEN_PUBLIC_DENIED` (which carries the private and metadata
    ranges);
  - a refused private address is reported in neither `asks` nor `privateAccess`. The exec
    result's stderr hint and the kernel note use the spec text: "Private addresses on this
    device belong to its hosting provider's infrastructure and are not reachable."
- Test: `test/live/permission-scopes.live.test.ts`, rewritten to call `runDeviceProviderConformance`
  (live, gated on `CAPYBARA_TEST_E2B_*`), plus the unit test
  `private addresses are refused without an ask`.

- [ ] **Step 1: Write the failing tests** named above.
- [ ] **Step 2: Run** `pnpm exec vitest run plugins/device-docker/test plugins/device-e2b/test`.
  Expected: FAIL.
- [ ] **Step 3: Implement.** Then rebuild the docker image.
- [ ] **Step 4: Run** the tests. The live e2b tests run with keys from the local env file, never
  printed. Expected: PASS.
- [ ] **Step 5:** Commit per plugin, `feat(device-docker)!: …` and `feat(device-e2b)!: …`, with
  changesets.

### Task 9: READMEs and guides for `@2` (small)

**Repository:** plugins.

**Files:** `plugins/device-docker/README.md`, `plugins/device-e2b/README.md`,
`plugins/device-local/README.md` and `plugins/device-local/guides/connect.md` / `connect.zh.md`.

- [ ] **Step 1:** Remove every mention of the staged runtime, permission support, reach, `policy`
  and `ceiling` commands. State each provider's declarations in one table, in the §5.2 wording.
  zh says 智能体 and never 企业.
- [ ] **Step 2:** `pnpm exec vitest run plugins/device-local/test/guide.test.ts`. Expected: PASS.
- [ ] **Step 3:** Commit `docs(device-*): describe device-provider@2 declarations`.

### Task 10: Train, pins and live acceptance

**Repository:** core and plugins.

- [ ] **Step 1:** The coordinator merges the core PR (Tasks 1–6), then the version PR for the SDK,
  testing and affected core packages. Inspect the generated version diff for an implicit device
  bump from the SDK dependency. Hold any release that would publish protocol 9 devices early.
- [ ] **Step 2:** Test Tasks 7–9 against the published SDK and testing packages. Verify one SDK
  resolution, no local links and the local-agents regression. Release the plugins train including
  Browser, local-agents and all three providers through the plugins PR and version PR.
- [ ] **Step 3:** Refresh core `packages/kernel/bootstrap.json` pins and run
  `pnpm check:bootstrap --network`. After the plugins and pins are available, ship the device
  changeset and release **device last**. Verify the published versions and protocol together.
  Protocol 8 devices (including rc.66) cannot connect to deployments running the new
  `device-local`. This brief gap is accepted before 0.1.0. Release device immediately after
  the pins land.
- [ ] **Step 4:** Schedule acceptance with the maintainer. Have the super admin review the pending
  local-agents revision on each deployment before testing (#1940). Use an isolated Mac setup and
  local Docker for Linux, with fresh `capybara-device login` and key enrollment. Keep live E2B
  checks separately gated on the approved environment. Record any unavailable cases explicitly.
  - `next dev` in the background, then `curl localhost:3000`, then the browser opens the page;
  - a private host ask, then remembered;
  - a signed outside-sandbox call;
  - on device-docker, an allowlist org refuses `example.org`;
  - on device-e2b, a `10.0.0.1` refusal with the spec text.
- [ ] **Step 5:** Tell the permission model coordinator (1847c618) that 5.1b may start against
  `@2`. Upgrade local dev; prod waits for the phase 4 milestone.
