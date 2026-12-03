# Host device services Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let a platform-trusted plugin run a device service outside the device sandbox on its
owner's personal machine (a host service), allowed on the machine by the owner, reachable from tool
calls in the owner's conversations and, before a conversation exists, from page actions; able to
send events up to its extension; not ended by sandbox suspension.

**Architecture:** The SDK gains `DeviceServiceSpec.host`, `permissions.deviceAccess.hostServices`, a
person scope and host-specific `ctx.deviceAccess` methods. The kernel admits a host service by
plugin trust, personal-device ownership, a host gate (outside-sandbox setting now, the #1194 reach
caps in Task 8) and the device's consent, with an audit entry instead of the command review.
`capybara-device` gets an unsandboxed launcher, a consent store with `capybara-device services
allow | list | revoke`, and keeps host services across suspension.

**Tech Stack:** TypeScript, NestJS kernel, Kysely/PG, BullMQ outbox jobs, Vitest, `capybara-device`
(Node, macOS).

**Spec:** `docs/superpowers/specs/2026-12-01-local-agents-design.md` (Part 1). This is plan 1 of 5;
the plans for Part 2 (external conversations), Part 4 (the `local-agents` plugin), Part 3 (peers)
and phase 5 (kernel approval contract, quotas)
are written after this one lands.

## Global Constraints

- Host services only for platform-trusted plugins: catalog item `owner_org_id IS NULL`; an
  org-owned plugin declaring `hostServices` is refused at import.
- Only on the acting person's own personal device (`devices.owner_kind = 'personal'`,
  `owner_account_id = accountId`).
- A tool call acts for the conversation's owner and is refused unless the triggering account is the
  owner; unattended runs are allowed (maintainer decision 2026-12-01).
- A host service launch is admitted by gate + consent digest, not by the command review, and writes
  the audit action `device.host_service.started` with `{ deviceId, extension, service, digest }`.
- Consent binds `<extension>.<service>` and `deviceServiceFilesDigest(files)`; a changed digest needs
  consent again.
- Host services are not stopped by suspension, `create` (generation change) or `cancelOwners`; they
  stop on `capybara-device` exit, revocation, plugin disable/uninstall, gate closing, or an explicit
  stop.
- Device service events are delivered at least once, in order per (device, service), through outbox
  rows and queue jobs with deterministic ids; no in-process state.
- Pre-0.1.0: no compatibility readers; applied migrations immutable.
- English code, comments, model-facing and audit text; UI text through i18n zh + en (zh: 超级管理员,
  智能体, never 企业 or the Latin `agent`).
- SDK public API change: `pnpm gen:sdk-api` + changeset bumping `@capybara-hq/plugin-sdk`;
  `capybara-device` change: changeset bumping `@capybara-hq/device`.
- New kernel integration tests are the default list; new kernel unit tests join
  `packages/kernel/test/unit-tests.json`, container tests `container-tests.json`.

## Review Focus

1. A plugin upgrade changes the service files: the next start must fail with `host_consent_missing`
   naming the exact `capybara-device services allow` command, never a generic error. (Task 4, Task 6)
2. The device goes idle and suspends while a host service runs: the host service keeps running and
   a later request reaches it. (Task 4)
3. Another member of a group thread triggers the tool: refused with `not_owner`, nothing starts on
   the owner's machine. (Task 6)
4. A platform plugin switched off in the org, or uninstalled, while its host service runs: further
   calls are refused and the service is stopped. (Task 6)
5. The owner revokes consent while the service runs: it stops at once and the next start asks for
   consent again. (Task 4)

---

### Task 1: SDK contract for host services

**Files:**
- Modify: `packages/plugin-sdk/src/device-provider.ts:486-517` (`DeviceServiceSpec`)
- Modify: `packages/plugin-sdk/src/permissions.ts:77,101,357-387`
- Modify: `packages/plugin-sdk/src/ctx.ts:191-353`
- Modify: `packages/plugin-sdk/src/device-service.ts:18-27,323-360`
- Modify: `packages/plugin-sdk/src/device-protocol.ts:65` (`DeviceFeature`)
- Modify: `packages/plugin-sdk/api/plugin-sdk.api.md` (generated), add `.changeset/host-device-services-sdk.md`
- Test: `packages/plugin-sdk/test/permissions-device-access.test.ts`, `packages/plugin-sdk/test/device-service.test.ts`

**Interfaces:**
- Produces:
  - `DeviceServiceSpec.host?: true`
  - `permissions.deviceAccess.hostServices?: string[]` (each also listed in `services`)
  - `interface DevicePersonHandle` (opaque, kernel-issued on `UiOrgActionArgs.person` /
    `UiOrgQueryArgs.person`, revoked when the handler settles; rulings R13, R16)
  - `interface DevicePersonScope { person: DevicePersonHandle; deviceId: string }`
  - `interface DeviceToolScope { call: ToolCallContext; deviceId: string }` (the very context the
    kernel passed to the running tool handler: a live call mark)
  - `interface PersonalDeviceView { deviceId: string; name: string; online: boolean; hostServices: boolean | null; outsideSandbox: boolean | null }`
  - On `DeviceAccessCtx`:
    - `ensureHostService(at: DeviceToolScope | DevicePersonScope, spec: DeviceServiceSpec): Promise<DeviceServiceStatus>`
    - `hostRequest(at: DeviceToolScope | DevicePersonScope, req: { service: string; body: Uint8Array; timeoutMs: number; ifRunning?: boolean }): Promise<Uint8Array>`
    - `onServiceEvent(service: string, handler: (e: { orgId: string; deviceId: string; accountId: string; body: Uint8Array; seq: number }) => Promise<void>): void`
    - `stopHostService(at: DeviceToolScope | DevicePersonScope, service: string): Promise<void>`
    - `personalDevices(args: { orgId: string; accountId: string }): Promise<PersonalDeviceView[]>`
  - `DeviceAccessErrorCode` adds `"host_not_declared" | "host_gate_closed" | "host_consent_missing" | "not_personal_device"`
  - `DeviceFeature` adds `"hostServices"`
  - `DEVICE_SERVICE_EVENT_SOCKET_ENV = "CAPYBARA_SERVICE_EVENT_SOCKET"`,
    `encodeServiceEventFrame({ seq: number; body: Uint8Array }): Uint8Array`,
    `parseServiceEventFrame(b: Uint8Array): { seq: number; body: Uint8Array } | null` (`seq` a
    non-negative safe integer, body at most 256 KiB)
  - `DevicesCtx.serviceEvent(args: { deviceId: string; service: string; seq: number; body: Uint8Array }): Promise<void>`
    (for dial-in providers; resolves once the kernel stored the event)

- [ ] **Step 1: Write the failing tests**

In `permissions-device-access.test.ts`:
```ts
it("accepts hostServices that are also declared services", () => {
  expect(() => validatePermissions("p", { deviceAccess: { services: ["agents"], hostServices: ["agents"] } }, [])).not.toThrow();
});
it("refuses a hostServices name missing from services", () => {
  expect(() => validatePermissions("p", { deviceAccess: { services: ["a"], hostServices: ["b"] } }, []))
    .toThrow(/hostServices "b" is not in deviceAccess.services/);
});
```
In `device-service.test.ts`:
```ts
it("round-trips a service event frame", () => {
  const f = encodeServiceEventFrame({ seq: 7, body: new Uint8Array([1, 2]) });
  expect(parseServiceEventFrame(f)).toEqual({ seq: 7, body: new Uint8Array([1, 2]) });
});
it("refuses a frame with a negative seq", () => {
  expect(parseServiceEventFrame(encodeRaw({ seq: -1, body: "" }))).toBeNull();
});
```

- [ ] **Step 2: Run to verify they fail**

Run: `pnpm exec vitest run packages/plugin-sdk/test/permissions-device-access.test.ts packages/plugin-sdk/test/device-service.test.ts`
Expected: FAIL (unknown key `hostServices`; `host` not accepted).

- [ ] **Step 3: Implement the types, the permission branch (update the unknown-key message at :368 to list `hostServices`) and `onServiceEvent`; document `service.event` in the protocol comment at `device-service.ts:1-31`.**

- [ ] **Step 4: Run the tests, then `pnpm gen:sdk-api` and `pnpm typecheck`**

Expected: tests PASS; the API report diff shows only the additions above.

- [ ] **Step 5: Write the changeset (minor for `@capybara-hq/plugin-sdk`) and commit**

```bash
git add packages/plugin-sdk .changeset/host-device-services-sdk.md
git commit -m "feat(plugin-sdk): declare host device services and person scope"
```

### Task 2: Kernel permission keys and the review display

**Files:**
- Modify: `packages/kernel/src/extensions/permission-set.ts:298,333,340`
- Modify: `packages/kernel/src/extensions/permission-view.ts:145-238,320-324`
- Modify: web i18n for the permission view (`apps/web/messages/{zh,en}.json`, keys next to the existing device-access ones)
- Test: `packages/kernel/test/extensions/permission-set.test.ts`, `permission-view.test.ts` (unit list)

**Interfaces:**
- Consumes: Task 1 `hostServices`.
- Produces: permission key `permissions.deviceaccess.host:<svc>`; view group entry with
  `risk: "high"` and text en "Run <service> on the owner's machine outside the sandbox",
  zh "在主人的电脑上以沙箱外方式运行 <service>".

- [ ] **Step 1: Failing tests**: `permission-set.test.ts` expects
  `["permissions.deviceaccess:agents", "permissions.deviceaccess.host:agents"]` for
  `{ services: ["agents"], hostServices: ["agents"] }`; `permission-view.test.ts` expects a
  high-risk entry with the texts above.
- [ ] **Step 2: Run** `pnpm exec vitest run packages/kernel/test/extensions/permission-set.test.ts packages/kernel/test/extensions/permission-view.test.ts` → FAIL.
- [ ] **Step 3: Implement** the key and the view entry; add both i18n strings.
- [ ] **Step 4: Run** the tests and `pnpm check:i18n` → PASS.
- [ ] **Step 5: Commit** `feat(kernel): show host device services in the permission review`.

### Task 3: Refuse host services in org-owned plugins

**Files:**
- Modify: `packages/kernel/src/catalog/plugin-import.ts:895-901`
- Modify: `packages/kernel/src/errors.ts` (`catalog.*` block)
- Modify: `apps/web/src/lib/catalog.ts` error copy (zh + en)
- Test: `packages/kernel/test/catalog/org-upload-extension.test.ts`

**Interfaces:**
- Produces: `ApiError("catalog.host_service_not_allowed", "Plugins owned by an org cannot declare host device services (permissions.deviceAccess.hostServices); ask the super admin to import it as a platform plugin.")`

- [ ] **Step 1: Failing test** `refuses an org upload whose extension declares hostServices`:
  prepare an org upload with `deviceAccess: { services: ["x"], hostServices: ["x"] }`; expect status
  400 and code `catalog.host_service_not_allowed`; a platform import of the same package succeeds.
- [ ] **Step 2: Run** `pnpm exec vitest run packages/kernel/test/catalog/org-upload-extension.test.ts` → FAIL.
- [ ] **Step 3: Implement** the check in the `owner !== undefined` block, reading
  `ext?.section.manifest.permissions.deviceAccess?.hostServices` (non-empty → refuse); register the code.
- [ ] **Step 4: Run** the test and `pnpm check` → PASS.
- [ ] **Step 5: Commit** `feat(kernel): refuse host device services in org-owned plugins`.

### Task 4: `capybara-device`: host launcher, consent store, CLI, lifetime

**Files:**
- Create: `packages/device/src/services/host-launcher.ts`
- Create: `packages/device/src/services/host-consent.ts`
- Create: `packages/device/src/commands/services.ts`
- Modify: `packages/device/src/services/supervisor.ts:121-193,471,598-660,781-1000`
- Modify: `packages/device/src/services/ops.ts:28-56,110,210`
- Modify: `packages/device/src/staged-device.ts:287,376-393,443-481,489-506`
- Modify: `packages/device/src/args.ts:9,73,140` and `packages/device/src/cli.ts:205-379`
- Add: `.changeset/host-device-services-device.md`
- Test: `packages/device/test/host-services.test.ts` (new, glob-collected), `packages/device/test/args.test.ts`

**Interfaces:**
- Consumes: Task 1 `DeviceServiceSpec.host`, `deviceServiceFilesDigest`, `DeviceFeature "hostServices"`.
- Produces:
  - Wire: `service.ensure` body gains `host?: true`; new error kind `consent_needed` with
    `{ key: "<extension>.<service>", digest: string }`; new op `{ op: "service.consent", name }` →
    `{ ok: true, result: { allowed: boolean; pendingDigest?: string } }`.
  - `hostServiceLauncher(o: { loginEnv: () => Promise<Record<string, string>> }): ServiceLauncher`:
    spawns `node <entry>` as the user, no sandbox grant, env = login environment (captured once per
    process from `$SHELL -l -c 'env -0'`, cached) plus `CAPYBARA_SERVICE_SOCKET` / state env; cwd =
    state dir.
  - `class HostConsentStore` over `~/.config/capybara-device/host-services.json`
    (`{ version: 1, allowed: { key, digest, allowedAt }[], pending: { key, digest, seenAt }[] }`,
    written under the existing policy lock): `isAllowed(key, digest)`, `notePending(key, digest)`,
    `allow(key)` (allows the pending digest), `revoke(key)`, `list()`.
  - `ServiceSupervisor.stopAll(opts: { includeHost: boolean })`; suspension paths (`create`,
    `cancelOwners`, new backend) pass `false`, dispose/exit pass `true`.
  - CLI: `capybara-device services list | allow <extension>.<service> | revoke <extension>.<service>`
    (the existing `service` command is untouched). `allow` prints extension, service and digest and
    asks `Allow? [y/N]` on a TTY; `revoke` stops the running service.
  - Hello `features` includes `"hostServices"` on macOS.

- [ ] **Step 1: Failing tests** in `host-services.test.ts` (use `service-fixture.ts`):
  - `starts a host spec only after consent`: ensure → `{ ok:false, error:{ kind:"consent_needed", key:"ext.agents", digest } }`; `allow("ext.agents")`; ensure → running.
  - `asks again when the files digest changes`.
  - `keeps host services across stopAll({ includeHost: false })` and stops them with `true`.
  - `revoke stops a running host service`.
  - `consent survives a supervisor restart`.
  - `host launch gets the login PATH and the real HOME` (inject `loginEnv`).
  In `args.test.ts`: `parses services allow ext.agents`, refuses `services allow nodot`.
- [ ] **Step 2: Run** `pnpm exec vitest run packages/device/test/host-services.test.ts packages/device/test/args.test.ts` → FAIL.
- [ ] **Step 3: Implement** the launcher, the store, supervisor routing (`spec.host` → host launcher;
  consent check before `start`; `notePending` on refusal), ops, CLI, lifetime and the feature flag.
- [ ] **Step 4: Run** the tests and `pnpm exec vitest run packages/device/test/services.test.ts` → PASS.
- [ ] **Step 5: Changeset (minor `@capybara-hq/device`) and commit** `feat(device): run consented host services outside the sandbox`.

### Task 5: Test fixtures for host services

**Files:**
- Modify: `packages/kernel/test/fixtures/plugins/device-fake/index.ts` (helpers near :248-330)
- Modify: `packages/kernel/test/fixtures/extensions/fake-device-access/index.ts:89,109`
- Modify: `packages/testing/src/fake-dial-in-machine.ts` (service ops)

**Interfaces:**
- Consumes: Task 4 wire shapes.
- Produces: `setFakeHostConsent(deviceId: string, key: string, allowed: boolean): void`,
  `fakeHostServiceRunning(deviceId: string, name: string): boolean`; `fake-device-access` declares
  `hostServices: ["echo-host"]` with `echoHostServiceSpec` (`host: true`) and registers tools
  `host_echo` (calls `ensureHostService` + `hostRequest` with the tool call) and a UI action
  `host_echo_page` (person scope).

- [ ] **Step 1:** Extend the fixtures; the existing `packages/kernel/test/device-access/device-access.test.ts` must still pass unchanged.
- [ ] **Step 2: Run** `pnpm exec vitest run packages/kernel/test/device-access/device-access.test.ts` → PASS.
- [ ] **Step 3: Commit** `test(testing): host service support in device fakes`.

### Task 6: Kernel admission, person scope and ctx wiring

**Files:**
- Create: `packages/kernel/src/device-access/host-services.ts` (`HostServiceAccess`, `@Injectable`)
- Create: `packages/kernel/src/device-access/host-gate.ts` (`HostServiceGate`, `@Injectable`)
- Modify: `packages/kernel/src/device-access/device-access.module.ts:29-32`
- Modify: `packages/kernel/src/ctx/create-ctx.ts:181-196,757-797`
- Modify: `AGENTS.md` (Device access and Sandboxes lines),
  `.agents/skills/writing-device-providers/SKILL.md`, `.agents/skills/writing-extensions/SKILL.md`
- Test: `packages/kernel/test/device-access/host-services.test.ts` (new, integration)

**Interfaces:**
- Consumes: Tasks 1, 4, 5; `DeviceAccess.usable` (`devices/access.ts:50`), `DevicesService.list`
  (`devices/devices.service.ts:320`), `PermissionFacts.deviceSandboxFacts(orgId, deviceId).box.outsideSandbox`,
  `ConversationDevices`, `audit(db, …)` (`identity/audit.ts:8`), catalog ownership (`catalog/ownership.ts:22`).
- Produces:
  - `HostServiceGate.refusal(orgId: string, deviceId: string): Promise<"outside_sandbox_off" | "reach_capped" | null>` (v1 checks outside-sandbox only; Task 8 adds reach).
  - `HostServiceAccess.ensure(caller: DeviceAccessCaller, at: DeviceToolScope | DevicePersonScope, spec: DeviceServiceSpec): Promise<DeviceServiceStatus>`, `.request(…)`, `.stop(…)`, `.personalDevices(…)`; mapped onto the Task 1 ctx methods.
  - Admission order (each refusal a `DeviceAccessError`): `host_not_declared` (service not in
    `hostServices`, `spec.host !== true`, or the catalog item is org-owned: a backstop to Task 3) →
    the existing extension-disabled refusal of `scopedDevice` (`device-access.service.ts:1116`) →
    `not_owner` (tool call whose trigger account is not the conversation owner) →
    `not_personal_device` → `host_gate_closed` → device `consent_needed` mapped to
    `host_consent_missing` with message
    `Allow it on the machine: capybara-device services allow <extension>.<service>`.
  - Tool-call scope: `{ orgId, accountId: conversation owner, deviceId: tool-chosen }`; unattended
    runs allowed; no command review; audit `device.host_service.started` (deduped per running
    process like `device.service_started` at `device-access.service.ts:370-405`).
  - Extension disabled or uninstalled: the existing lifecycle stop path also stops its host services
    on every personal device that runs them (`stopHostService` via the device).

- [ ] **Step 1: Failing tests** in `host-services.test.ts` (one app):
  - `starts a host service from a tool call of the owner, without a command review record`
  - `starts a host service from a page action with a person scope`
  - `runs for an unattended automation`
  - `refuses a group-thread member who is not the owner` (`not_owner`, fake shows nothing started)
  - `refuses a shared or another person's device` (`not_personal_device`)
  - `refuses when outside-sandbox work is off` (`host_gate_closed`)
  - `reports host_consent_missing with the allow command, and starts after consent`
  - `asks again after an upgrade changes the files`
  - `stops the host service when the extension is switched off in the org`
  - `writes device.host_service.started once per process`
  - `personalDevices lists only the person's personal devices with readiness`
- [ ] **Step 2: Run** `pnpm exec vitest run packages/kernel/test/device-access/host-services.test.ts` → FAIL.
- [ ] **Step 3: Implement** the gate, the access service and the ctx facade; update AGENTS.md and the two skills with the host service rules from the spec's "AGENTS.md rules touched".
- [ ] **Step 4: Run** the test, `device-access.test.ts`, `pnpm check:kernel-conventions` and `pnpm typecheck` → PASS.
- [ ] **Step 5: Commit** `feat(kernel): admit consented host device services on personal devices`.

### Task 7: Device service events

**Files:**
- Create: `packages/kernel/src/migrations/NNNN_device_service_events.sql` (number allocated at merge)
- Create: `packages/kernel/src/device-access/service-events.ts` (`ServiceEvents` `@Injectable`,
  `ServiceEventProcessor` `@Processor` under `WorkerModule`)
- Modify: `packages/kernel/src/infra/outbox/registry.ts`, `packages/kernel/src/db/kernel-schema.ts`,
  `packages/kernel/src/ctx/create-ctx.ts` (`devices.serviceEvent`, `deviceAccess.onServiceEvent`)
- Modify: `packages/device/src/services/supervisor.ts` (event socket for host services, relay)
- Test: `packages/kernel/test/device-access/service-events.test.ts` (new, integration),
  `packages/device/test/host-services.test.ts`

**Interfaces:**
- Consumes: Task 1 frames, `DevicesCtx.serviceEvent`, `onServiceEvent`; Task 4 host launch.
- Produces:
  - Table `capybara.device_service_events (org_id, device_id, extension, service, seq, body bytea,
    created_at, delivered_at)`, primary key `(device_id, extension, service, seq)`, with its
    `org_scope` RLS policy in the same migration.
  - `serviceEvent` inserts the row in a `@Transactional()` method (a duplicate seq is a no-op) and
    owes outbox job `cap-device-service-events` with job id
    `dse-<deviceId>-<extension>-<service>`; the processor delivers undelivered rows in `seq` order to
    the extension's handler, marks each delivered, and stops at the first handler failure (BullMQ
    retries). Delivered rows older than 7 days are deleted by a `@LockedCron` sweep.
  - Device side: a host service gets `CAPYBARA_SERVICE_EVENT_SOCKET`; frames it writes are relayed
    as `{ op: "service.event", name, seq, body }` and kept in the state directory until the
    provider acknowledges them, then resent on reconnect.

- [ ] **Step 1: Failing tests**: kernel `delivers events in seq order to the handler`,
  `a duplicate seq is stored once`, `a failing handler is retried and later events wait`,
  `an event for a disabled extension is dropped with a log line`; device `relays frames and resends
  unacknowledged ones after reconnect`.
- [ ] **Step 2: Run** `pnpm exec vitest run packages/kernel/test/device-access/service-events.test.ts packages/device/test/host-services.test.ts` → FAIL.
- [ ] **Step 3: Implement**; `pnpm check:org-filter` and `pnpm check:outbox-registry` must pass.
- [ ] **Step 4: Run** the tests → PASS.
- [ ] **Step 5: Commit** `feat(kernel): deliver device service events to extensions`.

### Task 8: Reach-cap gate and revocation (blocked on #1194 implementation)

Start only after the #1194 implementation has merged `devices.projectReach.ceiling`, the org
`projectReach` override and its revocation path. Re-read the merged code; if names differ from the
#1194 spec, use the merged ones.

**Files:**
- Modify: `packages/kernel/src/device-access/host-gate.ts`
- Modify: the #1194 revocation path (the outbox job that ends nonconforming services on narrowing)
- Test: `packages/kernel/test/device-access/host-services.test.ts`

**Interfaces:**
- Consumes: #1194 effective platform and org caps (not the owner's reach).
- Produces: `HostServiceGate.refusal` returns `"reach_capped"` when the platform or org cap is below
  `machine`; narrowing a cap below `machine` stops host services on the affected devices through the
  #1194 revocation path before further device work is admitted.

- [ ] **Step 1: Failing tests**: `refuses when the org caps project reach at paths`; `an owner reach of paths alone does not close the gate`; `narrowing the platform cap stops a running host service`.
- [ ] **Step 2: Run** the test file → FAIL.
- [ ] **Step 3: Implement**.
- [ ] **Step 4: Run** the test file → PASS.
- [ ] **Step 5: Commit** `feat(kernel): close host services under project reach caps`.

### Task 9: device-local forwarding (plugins repo, after the SDK and device releases)

**Files:**
- Modify: `plugins/device-local/src/provider.ts:611-730`, `src/report.ts`, `src/hello.ts:139`
- Test: `plugins/device-local/test/services.test.ts`, `hello.test.ts`

**Interfaces:**
- Consumes: released `@capybara-hq/plugin-sdk` and `@capybara-hq/device` with Tasks 1 and 4.
- Produces: `ensureService` forwards `host: true`; relays `service.event` to `ctx.devices.serviceEvent` and acknowledges after it resolves; maps `consent_needed` to the provider error the
  kernel turns into `host_consent_missing`; new `serviceConsent(h, name)` request; host capability
  from the `hostServices` hello feature.

- [ ] **Step 1: Failing tests**: `forwards host and maps consent_needed`; `reports hostServices from the hello`.
- [ ] **Step 2: Run** `pnpm exec vitest run plugins/device-local/test/services.test.ts` (in the plugins repo) → FAIL.
- [ ] **Step 3: Implement** (bump the SDK with the pnpm override the plugins repo needs).
- [ ] **Step 4: Run** → PASS; changeset for the plugin.
- [ ] **Step 5: Commit** `feat(device-local): forward host device services`.

## Waves

- Wave 1 (parallel, disjoint files): Task 1.
- Wave 2 (parallel): Tasks 2, 3, 4 (after Task 1).
- Wave 3: Task 5, then Task 6 (trust boundary: reviewed alone on the most capable model), then Task 7 (migration + multi-replica: reviewed alone).
- Wave 4: Task 9 after the release; Task 8 when #1194's implementation has merged (trust boundary:
  reviewed alone).
