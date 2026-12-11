# Device model simplification, phase 4: clean-up Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task, wave-planned (`wave-planned-subagent-development`). Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:**
- **Delete** what is left of the old model: loopback port grants, the platform and org ceiling
  layers with their config keys, org settings, columns and tables, and the old settings sections.
- **Replace** the layered network for devices without an owner with one public-network setting
  (a platform default that an org may narrow).
- **Rewrite** AGENTS.md and the device skills, and mark the superseded specs.

**Architecture:**
- **One network rule.** After phase 3, `OperationRulesService.forOperation` (phase 1) is the only
  rule function. Its `publicNetwork` for a device without an owner now comes from one platform
  setting plus an optional org narrowing. That retires `effectiveDeviceSandbox` and its layers.
- **Epoch bumps.** The work that `PermissionCeilingWrites.publishLocked` still does moves to a
  small `DeviceRuleWrites`: bump the epoch, invalidate Full-access consent, revoke intents.
- **Loopback.** Loopback is open on every device since phase 1, and the kernel stopped sending
  `loopbackPorts` in phase 3. So the grant machinery is inert and is deleted whole.
- **Migrations.** Applied migrations stay untouched. New contract migrations drop the tables and
  columns.

**Tech Stack:** TypeScript, NestJS kernel, Kysely/PG, config schema (`adding-config` skill),
Next web app with `@capybara-hq/design`, Vitest.

**Spec:** `docs/superpowers/specs/2026-12-06-device-model-simplification-design.md` §6.5 (public
internet), §6.6, §6.8 (settings), §7, §8 phase 4, and "AGENTS.md rules touched". The overview is
[2026-12-11-device-model-simplification.md](2026-12-11-device-model-simplification.md).

## Global Constraints

The overview's global constraints apply. In addition:

- **The network rule for devices without an owner (decided names).** These replace
  `devices.network.default`, `devices.network.ceiling` and `sandbox.limits.egress` / `allowHosts`
  / `orgHosts`:
  - deployment config `devices.network.mode: "open" | "allowlist"` (default `open`, hot,
    `platformOnly`);
  - deployment config `devices.network.hosts: string[]` (hot, `platformOnly`);
  - org setting `deviceNetwork: { hosts: string[] } | null`, an org allowlist that narrows.

  The effective rule:
  - With no org setting, it is the platform's: `open`, or `allowlist` with the platform's hosts.
  - With an org setting, it is always an allowlist. The hosts are the org's hosts; when the
    platform is itself an allowlist, they are intersected with the platform's hosts. An org can
    narrow and never widen.
  - There is no per-device setting and no member-to-admin request flow.
- A host off the list is refused with the model-facing note "This host is not on the
  organization's network allowlist for this device; an org admin can add it." Nothing is asked.
- A provider without `egressAllowlist` is unavailable in an org whose effective rule is an
  allowlist. Phase 3 Task 3 added `device.provider_no_allowlist`, and it is kept.
- `org_network_allowances` stays. It holds the extensions' `ctx.net` private endpoints (spec
  corrected 2026-12-11).
- `devices.allowedProfiles` and the org tool policy stay.
- AGENTS.md changes exactly as the spec's "AGENTS.md rules touched" says, and its line count must
  go down (`pnpm check:agent-docs-budget`).

## Review Focus

1. **Org narrowing.** An org sets an allowlist while the platform default is `open`. A device
   without an owner reaches only the org's hosts, and the device with an owner in the same org
   stays fully open. (Task 3: `org allowlist narrows only devices without an owner`.)
2. **Stored grants after the loopback key goes.** An extension revision granted before this
   change carries the removed `permissions.deviceaccess.loopbackports` key. The extension still
   loads and its other keys still apply. (Task 1: `a stored grant with the removed loopback key
   still loads`.)
3. **Live narrowing.** The platform switches from `open` to `allowlist` while a command runs on a
   device without an owner. New execs see the allowlist at once through the epoch, and an
   in-flight exec is not left on the wider rule past its lease. (Task 3: dual-replica
   `platform narrowing reaches both replicas`.)
4. **Stale requests.** A member still holds an old `network_allowlist` catalog request link. The
   route is gone with a 404, and the admin inbox has no orphaned request. (Task 4: `network
   requests are gone`.)
5. **Settings page shrink.** `/settings/sandbox` still renders for an org admin and a member,
   with only the public-network section, and its loading skeleton matches. (Task 5:
   `settings sandbox shows only the public network`.)

---

### Task 1: Delete loopback port grants from the kernel and SDK

**Repository:** core. **Review:** independent (migration, extension grants).

**Files:**
- Delete:
  - `packages/kernel/src/sandbox/loopback-grants.ts`, `loopback-grant-records.ts`,
    `loopback-live-ports.ts` and `loopback-expiry.job.ts`;
  - `packages/kernel/src/tools/loopback-asks.ts`;
  - the tests `packages/kernel/test/sandbox/loopback-grants.test.ts`,
    `loopback-review.unit.test.ts`, `packages/kernel/test/device-access/loopback-grants.dual.test.ts`,
    `packages/kernel/test/tools/loopback-asks-service.test.ts` and `loopback-asks.unit.test.ts`,
    with their entries in `unit-tests.json` / `container-tests.json`.
- Modify:
  - `packages/kernel/src/roles/worker.module.ts`: remove `LoopbackExpiryJob`;
  - `packages/kernel/src/infra/outbox/registry.ts:587`: remove `device-loopback-refresh`;
  - `packages/kernel/src/runtime/maintenance.ts`: remove its dispatch;
  - `packages/kernel/src/sandbox/sandbox.module.ts`;
  - `packages/kernel/src/tools/pipeline.ts`: remove `loopbackBlocked` (`:4016`) and its call site;
  - `packages/kernel/src/tools/network-asks.ts`: remove the `loopback` detail routing in
    `settledNetworkNotes`;
  - `packages/kernel/src/tools/approvals.service.ts`: remove `LoopbackAskDetail` (`:199`),
    `settleLoopbackAsks` and the `loopback` member of `NetworkAskDetail`;
  - `packages/kernel/src/sandbox/review/permission-candidate.ts`: remove the `loopback-port`
    crossing in `approverForCrossing`;
  - `packages/kernel/src/sandbox/permission-call-types.ts`: remove the `loopback-port` crossing
    kind;
  - `packages/kernel/src/device-access/device-access.service.ts`: remove `grantLoopbackPort`,
    `revokeLoopbackPort`, `loopbackPorts` and the loopback ask in `reportBlockedHosts`;
  - `packages/kernel/src/orgs/offboarding.ts`, `conversations/conversations.service.ts` and
    `devices/devices.service.ts`: remove the loopback clean-up calls.
- Modify (SDK):
  - `packages/plugin-sdk/src/ctx.ts`: remove `grantLoopbackPort` / `revokeLoopbackPort` /
    `loopbackPorts`, `LoopbackGrantSource`, `LoopbackGrantView`, and the error codes
    `loopback_not_declared`, `loopback_unavailable` and `loopback_limit`;
  - `packages/plugin-sdk/src/device-provider.ts`: remove `LOOPBACK_GRANT_HOSTS`,
    `isLoopbackGrantHost`, `LOOPBACK_DATABASE_PORTS` and `LOOPBACK_MAX_PORTS_PER_SERVICE`;
  - `packages/plugin-sdk/src/permissions.ts:659-671`: `deviceAccess` keys become `services`,
    `siteAccess` and `hostServices`;
  - `packages/plugin-sdk/src/permission-catalog.ts`: remove `DEVICE_LOOPBACK_PORTS_KEY`;
  - `packages/plugin-sdk/src/permission-declarations.ts`.
- Modify: `packages/kernel/src/extensions/permission-set.ts`, `revocation-leases.ts` and
  `permission-view.ts:332`. A stored grant that carries the removed key ignores it: the key is
  dropped when the grant is read, and the rest of the grant is unchanged. This is not a
  compatibility reader. The contract migration below strips the key from the stored rows. The
  read-side drop only guards the window between deploy and migrate, and it is deleted in the same
  PR if the migration runs before the kernel starts (check the start gate).
- Create: `packages/kernel/src/migrations/02NN_drop_device_loopback_grants.sql`. It drops
  `device_loopback_grants` and removes `permissions.deviceaccess.loopbackports` from
  `extension_revision_grants` key arrays, with the destructive-statement exemption comment.
- Test: `packages/kernel/test/extensions/permission-set.test.ts` (extended) and the migration test
  `packages/kernel/test/migrations/02NN_drop_device_loopback_grants.test.ts`.
- Generated: `pnpm gen:sdk-api`. Add `.changeset/drop-loopback-grants.md` for plugin-sdk.

- [ ] **Step 1: Write the failing tests:**
  - `a stored grant with the removed loopback key still loads`: seed a grant row whose keys include
    the loopback key, run the migration, and the extension activates with its other keys.
  - The migration test asserts that the table is gone and that no grant row still lists the key.
  - The SDK test `permissions.deviceAccess refuses loopbackPorts` expects a validation error naming
    the allowed keys.
- [ ] **Step 2: Run**
  `pnpm exec vitest run packages/kernel/test/extensions/permission-set.test.ts packages/plugin-sdk/test`.
  Expected: FAIL.
- [ ] **Step 3: Implement** the deletions and the migration.
- [ ] **Step 4: Run** the tests, plus `pnpm exec vitest run packages/kernel/test/tools packages/kernel/test/device-access`
  and `pnpm typecheck`. Expected: PASS.
- [ ] **Step 5:** Commit `refactor!: delete loopback port grants`.

### Task 2: The browser plugin drops its loopback grant parts

**Repository:** plugins.

**Files (plugins `origin/main`):**
- Modify:
  - `plugins/browser/src/index.ts`: remove `permissions.deviceAccess.loopbackPorts` (`:239-244`),
    the deviceAccess pass-through (`:268-273`) and the UI routes `/ui/loopback-ports` (`:174-197`);
  - `plugins/browser/src/routes.ts`: remove `:225-262` and the `loopback_not_declared` handling;
  - `plugins/browser/src/browser.ts`: remove `liveLoopbackPorts`, `refreshLoopbackPorts` and the
    loopback class in `reportBlockedHosts`.
- Delete: `plugins/browser/daemon/loopback.ts`.
- Modify:
  - `plugins/browser/daemon/actions.ts`: remove the loopback class (`:150-155`), the note
    (`:212-224`), `installLoopbackRoute`, `loopbackPortsChanged`, `loopbackAsk` and
    `onLoopbackRoute`;
  - `plugins/browser/daemon/main.ts`: remove the `loopback_ports` op;
  - the panel `plugins/browser/ui-src/panel/{i18n,page,panel}.ts`: remove the `#loopback` strip
    and the `loopback*` strings.
- **Keep** `plugins/browser/daemon/devtools-site.ts:140` (the loopback exemption from site
  approval).
- **Check** `plugins/browser/daemon/chromium.ts:323-394`. Chromium must reach loopback directly
  now. Remove the `<-loopback>` proxy-bypass inversion if it forces loopback through the proxy,
  and keep it if it only bypasses.
- Test: `plugins/browser/test/daemon/*`. Add `localhost dev server opens without a grant`, which
  serves on `127.0.0.1:<port>` and navigates there with no grant. Also
  `plugins/browser/test/routes.test.ts` loses the loopback routes.

- [ ] **Step 1: Write** `localhost dev server opens without a grant`.
- [ ] **Step 2: Run** `pnpm exec vitest run plugins/browser/test`. Expected: FAIL while the daemon
  still routes loopback through the grant check.
- [ ] **Step 3: Implement** the deletions.
- [ ] **Step 4: Run** the browser tests. Expected: PASS.
- [ ] **Step 5:** Commit `feat(browser)!: localhost needs no grant`, with a changeset.

### Task 3: One public-network setting for devices without an owner

**Repository:** core. **Review:** independent (multi-replica, migration).

**Files:**
- Modify: `packages/kernel/src/config/schema.ts`:
  - delete `sandbox.limits.egress` (`:2632`), `allowHosts` (`:2646`) and `orgHosts` (`:2662`),
    `devices.outsideSandbox` (`:2685`), `devices.network.default` / `.ceiling` (`:2721`, `:2731`)
    and `devices.projectReach.ceiling` (`:2750`);
  - add `devices.network.mode` and `devices.network.hosts` (meta: hot, platformOnly, English
    descriptions);
  - then `pnpm gen:config-docs` to update `docs/config.md`.
- Create: `packages/kernel/src/sandbox/device-rule-writes.ts`, `DeviceRuleWrites`:
  - `publishLocked(subject, level: "platform" | "org" | "device" | "root", { invalidateFullConsent?: boolean })`;
  - it bumps `permission_authority_epochs`, optionally bumps `full_revision`, and revokes matching
    intents;
  - it owes no loopback refreshes (Task 1) and does no reach work.
- Delete:
  - `packages/kernel/src/sandbox/permission-ceiling-writes.ts`, moving its 16 importers to
    `DeviceRuleWrites`;
  - `device-sandbox.ts` and `device-sandbox-settings.ts`;
  - the layered parts of `modes.ts` (`effectiveDevicePolicy`, `orgEffectiveHosts`);
  - `packages/kernel/src/orgs/device-network-setting.ts`, which is replaced by the small schema
    below;
  - `browse-roots.ts`, if phase 1 left it.
- Modify: `packages/kernel/src/sandbox/operation-rules.ts`. Add `publicNetworkFor(orgId)`, which
  computes the rule from Global Constraints. Use it for devices without an owner.
- Modify: `packages/kernel/src/sandbox/permission-facts.ts`. Drop `deviceSandboxFacts` layers,
  `hostCeiling` and `refusal` / `listAddRefusal` / `changeHint`, and expose
  `publicNetwork: "open" | { allowlist }`. Also update `permission-availability.ts`, and in
  `tools/network-asks.ts` replace the `org` layer branch with the allowlist note.
- Modify: `packages/kernel/src/identity/settings.ts`. Replace the deployment patch keys
  `devicesNetwork` / `devicesOutsideSandbox` / `devicesProjectReach` with `devicesNetwork:
  { mode, hosts }`.
- Modify: `packages/kernel/src/orgs/settings.service.ts`. `OrgSettingsSchema.deviceNetwork`
  becomes `{ hosts: string[] } | null`. Remove `outsideSandbox`. A write runs in `@Transactional`
  under the authority lock and calls `DeviceRuleWrites.publishLocked(org)`.
- Modify: `packages/kernel/src/platform/ops/org-settings.ops.ts`. Narrow-only: a token or Platform
  write may set or shrink the org's hosts and may not clear the setting (clearing widens). Run
  `pnpm check:platform-ops`.
- Create: `packages/kernel/src/migrations/02NN_device_network_setting.sql`:
  - drop `devices.network_mode` and `network_hosts`;
  - remove the keys `outsideSandbox`, `projectReach` and `deviceNetwork` from `orgs.settings`;
  - delete the `deployment_settings` rows of the removed keys;
  - all with exemption comments. Nothing is converted: rc deployments set the new values again.
- Test:
  - `packages/kernel/test/sandbox/operation-rules.test.ts` (unit);
  - `packages/kernel/test/orgs/settings.test.ts` and `packages/kernel/test/identity/settings.test.ts`;
  - `packages/kernel/test/sandbox/mode-limits.dual.test.ts`, rewritten as
    `public-network.dual.test.ts` in `container-tests.json`;
  - delete `device-sandbox.test.ts`, `device-sandbox-settings.test.ts`,
    `packages/kernel/test/config/device-sandbox-config.test.ts` and `modes.test.ts`, or shrink
    them to what remains.

**Interfaces:**
- Consumes: phase 1 `OperationRulesService`; phase 3 `DeviceProviders.declarations`.
- Produces:
  - `publicNetworkFor(orgId): Promise<"open" | { allowlist: string[] }>`;
  - `DeviceRuleWrites.publishLocked`;
  - `GET/PATCH /api/v1/orgs/:org/settings` with `deviceNetwork: { hosts } | null`;
  - `GET/PUT /api/v1/admin/settings` with `devicesNetwork: { mode, hosts }`.

- [ ] **Step 1: Write the failing tests:**
  - Unit `publicNetworkFor`:

    | Platform | Org | Effective |
    |---|---|---|
    | open | null | open |
    | open | `{hosts:[a]}` | allowlist `[a]` |
    | allowlist `[a,b]` | `{hosts:[b,c]}` | allowlist `[b]` |
    | allowlist `[a]` | null | allowlist `[a]` |

  - Integration `org allowlist narrows only devices without an owner`: a device-fake device gets
    `publicNetwork` `{ allowlist: [a] }`, and the fake-dial-in device in the same org gets `open`.
  - The Platform op test `a token cannot clear the org allowlist`.
  - Dual-replica `platform narrowing reaches both replicas`: replica A PUTs `mode: allowlist`, and
    the next exec admitted on replica B carries the allowlist (the epoch bumped in the writing
    transaction).
- [ ] **Step 2: Run** `pnpm exec vitest run packages/kernel/test/sandbox/operation-rules.test.ts packages/kernel/test/orgs/settings.test.ts`
  and the container test. Expected: FAIL.
- [ ] **Step 3: Implement** the config, the service, the migration and the deletions.
- [ ] **Step 4: Run** the tests, plus `pnpm exec vitest run packages/kernel/test/sandbox packages/kernel/test/tools`,
  `pnpm check:config-docs`, `pnpm check:platform-ops` and `pnpm check:org-filter`. Expected: PASS.
- [ ] **Step 5:** Commit `refactor(kernel)!: one public-network setting for devices without an owner`.

### Task 4: Delete project reach, outside-sandbox settings and network requests

**Repository:** core. **Review:** independent (Platform tool narrowing, migration).

**Files:**
- Modify:
  - `packages/kernel/src/orgs/security-settings.service.ts` and `settings.service.ts`
    (`updateSecurityCeilingsLocked`): drop `projectReach`;
  - `PATCH /api/v1/orgs/:org/settings/security` accepts `allowedProfiles`, `tools` and `gitPush`;
  - `packages/kernel/src/platform/ops/org-settings.ops.ts`: drop the project reach op fields.
- Delete: the catalog request kind `network_allowlist`. That means `catalog/requests.service.ts:69`
  and `requestNetwork` (`:442`), and `POST /api/v1/orgs/:orgId/catalog-requests/network`
  (`catalog/org-catalog.controller.ts:354`).
- Create: `packages/kernel/src/migrations/02NN_drop_network_requests.sql`. It deletes the catalog
  request rows of that kind and drops the kind from the check constraint, if one exists.
- Modify: `packages/kernel/src/errors.ts`. Delete the error codes that only these paths raised
  (`device.outside_sandbox_not_allowed`, `device.project_outside_mode`, `device.network_not_allowed`
  where unused). Check each with grep.
- Test:
  - `packages/kernel/test/catalog/network-requests.http.test.ts`, rewritten to `network requests
    are gone` (404 on POST; no rows after the migration);
  - `packages/kernel/test/orgs/security-settings.test.ts` (unit): `projectReach` is refused as an
    unknown key.

- [ ] **Step 1: Write the failing tests** named above.
- [ ] **Step 2: Run** them. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** them plus `pnpm check:platform-ops`. Expected: PASS.
- [ ] **Step 5:** Commit `refactor(kernel)!: drop project reach, outside-sandbox settings and network requests`.

### Task 5: Web settings and conversation pieces lose the layers

**Repository:** core.

**Files:**
- `apps/web/src/app/(app)/settings/sandbox/view.tsx`:
  - delete the `outside-sandbox` section (`:275-305`) and `sandbox-limits` (`:437-458`);
  - `device-network` becomes a public-network section for devices without an owner: the
    platform's mode as read-only text, plus the org allowlist editor (hosts; "follow the platform"
    clears it, which only the interactive web route allows);
  - drop the `?allowHost=` prefill;
  - update the skeleton (`:137-152`).
- `apps/web/src/app/(app)/settings/security/view.tsx`: delete `org-security-reach` (`:313-341`).
- `apps/web/src/app/(app)/admin/settings/view.tsx`: delete `OutsideSandboxSection` (`:1013`) and
  `ProjectReachSection` (`:1091`), and their skeletons (`:206`, `:225`). `DeviceNetworkSection`
  (`:1136`) becomes mode plus host list.
- `apps/web/src/lib/org-settings.ts`, `org-security.ts`, `admin.ts`, `devices.ts`
  (`DeviceSandboxView`, `:57-83`) and `permissions.ts` (`ConsentReach`, `HostGrantCeiling`,
  `outsideSandboxCeiling`).
- `apps/web/src/components/conversation/NetworkFacts.tsx`: one allowlist fact, with no layers and
  no `AskAdminDialog`. `PermissionPicker.tsx`: remove `fullAccessReachesOutside` and the ceiling
  props.
- `apps/web/src/components/ApprovalCard.tsx`: delete `LoopbackAsk` / `loopbackAskOf`
  (`:760-780`) and the loopback branches (`:387-412`, `:431-433`). Remove `kind: "loopback"` from
  `apps/web/src/lib/approvals.ts:55` and the `loopback-port` crossing from `conversations.ts`.
- `packages/design/src/conversation/hitl.tsx`: `NetworkFact` drops `layer`.
- `apps/web/src/lib/audit-actions.ts`: drop `deviceLoopbackGranted` / `deviceLoopbackRevoked`.
- `apps/web/messages/en.json` / `zh.json`: delete the keys of removed UI, and run `pnpm check:i18n`.
- Delete `apps/web/test/org-network-allowances.test.tsx` only if it covers the removed request
  flow. It must not be deleted if it covers `org_network_allowances`, which stays.
- Test:
  - `apps/web/test/settings-sandbox.test.tsx`: `settings sandbox shows only the public network`,
    for an org admin and a member;
  - `apps/web/test/org-security.test.tsx`: no reach select;
  - `apps/web/test/admin-settings.test.tsx`: mode plus hosts saves `devicesNetwork`;
  - `apps/web/test/network-facts.test.tsx`, `permission-picker.test.tsx` and
    `approval-card.test.tsx` (no loopback card).

- [ ] **Step 1: Update the tests** above to the new UI. Run
  `pnpm exec vitest run apps/web/test/settings-sandbox.test.tsx apps/web/test/admin-settings.test.tsx`.
  Expected: FAIL.
- [ ] **Step 2: Implement** with design components only (`pnpm check:web-ui`).
- [ ] **Step 3: Run** the web tests, `pnpm check:web-ui` and `pnpm check:i18n`. Expected: PASS.
  `/dev/ui` catalog entries using `layer` are updated. Visual baselines are refreshed only by the
  `visual-update` workflow.
- [ ] **Step 4:** Commit `refactor(web): settings and conversation lose the ceiling layers`.

### Task 6: Leftover device wording (small)

**Repository:** core. Antigravity.

**Files:** `apps/web/messages/en.json` / `zh.json`, the keys listed by the web mapping:
- `errors.device.files_lost` and `files_on_device`;
- `errors.sandbox.open_network_refused` and `create_failed`;
- `chat.deviceOffline`;
- `orgSettings.deviceNetwork.*`, `admin.settings.deviceNetwork.*`;
- `admin.overview.health.deviceParts.dialIn` (zh 本机).

Keep the local-agents strings (本地智能体 names the plugin, not a device kind).

- [ ] **Step 1:** Rewrite each string so that it names the device and its provider, never
  "local" / "cloud" / 本地设备 / 云端设备. zh says 智能体 and never 企业.
- [ ] **Step 2:** `pnpm check:i18n` and
  `pnpm exec vitest run apps/web/test/devices.test.tsx apps/web/test/device-page.test.tsx`.
  Expected: PASS.
- [ ] **Step 3:** Commit `fix(web): name devices by provider, not local or cloud`.

### Task 7: AGENTS.md and the core skills

**Repository:** core.

**Files:** `AGENTS.md`, `.agents/skills/writing-device-providers/SKILL.md` and
`.agents/skills/writing-extensions/SKILL.md` (the host-service text).

- [ ] **Step 1:** Edit AGENTS.md exactly as the spec's "AGENTS.md rules touched":
  - **Device access (`ctx.deviceAccess`):** the new sentence. It may already be edited after
    phase 2; verify.
  - **Sandboxes:** the new clause. "every command and outside write passes the command review,
    failing closed; abort kills; never publish the socket proxy on a host address" stays.
  - **Platform tool:** drop "project reach".
  - **Repository map:** the `packages/device` line, unless phase 2 added a dependency (then
    `check:deps` and the map changed there).
- [ ] **Step 2:** Rewrite `writing-device-providers` for `@2`:
  - the description names `device-provider@2`, declarations, `OperationRules`, the conformance
    suite and exec intents keyed by tag;
  - the `Rules from AGENTS.md` section matches AGENTS.md;
  - delete the sections on `permissionSupport`, `effectiveDeviceSandbox` and the ceiling layers,
    project reach, `limitedBy` / `changeHint`, loopback ports, and the own-listener rules;
  - rewrite "Host services" for the §6.2 gate order, consent and signatures (§6.10);
  - point tests at `runDeviceProviderConformance`.

  In `writing-extensions`, replace the host gate and `services allow` text with the machine
  switch, the per-service dialog and `host_consent_missing`.
- [ ] **Step 3:** Run `pnpm check:agent-docs-budget` (expect fewer lines), `pnpm check:agent-docs`
  and `pnpm check`. Expected: PASS.
- [ ] **Step 4:** Commit `docs: AGENTS.md and device skills for the simplified device model`.

### Task 8: The plugins skill (small)

**Repository:** plugins. Antigravity, with the Task 7 text as the source.

**Files:** `.agents/skills/writing-device-providers/SKILL.md` (plugins).

- [ ] **Step 1:** Rewrite these sections for `@2`:
  - the contract;
  - "Limits and network": declarations, `rules`, metadata closed, loopback open, private hosts
    and the e2b refusal;
  - "Security";
  - "Tests": run `runDeviceProviderConformance`.

  Delete everything about the staged runtime, `networkAllowlist`, `update` / `limitsApplyAt` and
  the operation surface.
- [ ] **Step 2:** Commit `docs(skills): writing-device-providers for device-provider@2`.

### Task 9: Superseded spec notes (small)

**Repository:** core. Antigravity.

**Files:** under `docs/superpowers/specs/`.

- [ ] **Step 1:** Add a note at the top of each spec or section, of the form "Superseded by
  `2026-12-06-device-model-simplification-design.md` (core#1556): …":
  - `2026-11-28-browser-loopback-port-grants-design.md` (whole);
  - `2026-11-23-docker-device-without-host-python-design.md` (whole);
  - `2026-12-01-org-security-ceilings-design.md` §Project reach;
  - `2026-11-19-approval-only-profiles-design.md` §Settings model layers, and the address classes
    of §Open network;
  - `2026-11-21-device-provider-design.md` §6.1, §6.3, §7.1, §7.3;
  - `2026-11-12-network-ask-to-allow-design.md` §5, §6.3;
  - `2026-12-01-local-agents-design.md`: the host gate (call 1) and the CLI consent (call 3);
  - `2026-11-15-org-egress-ceiling-design.md`: its parts on devices with an owner.

  The notes from earlier phases' PRs stay. This task adds any that are missing.
- [ ] **Step 2:** Check `2026-11-12-sandbox-dev-tiers-design.md` and
  `2026-11-23-docker-in-place-network-update-design.md` for references to the deleted pieces, and
  add a note where one exists.
- [ ] **Step 3:** `pnpm check` (doc links). Commit `docs: mark specs superseded by the device model
  simplification`.

### Task 10: Final train and the milestone upgrade

- [ ] **Step 1:** Core PR(s) for Tasks 1, 3–7 and 9, then the core version PR.
- [ ] **Step 2:** Plugins PR for Tasks 2 and 8, then the plugins version PR. Then core pin bumps
  (`bootstrap.json`, `pnpm check:bootstrap --network`).
- [ ] **Step 3:** Milestone upgrade:
  - local dev, then prod (`ssh prod`), with the catalog upgraded to the pinned versions and the
    new review keys approved in the web;
  - every machine runs `capybara-device login` again;
  - check `readyz` and that the extensions load.
- [ ] **Step 4:** Live acceptance:
  - on a device without an owner, an org allowlist refuses a host with the admin note, and the
    platform switch reaches running replicas;
  - the browser opens `localhost:3000` with no grant UI;
  - `/settings/sandbox`, `/settings/security` and `/admin/settings` render for each role;
  - close core#1556.
