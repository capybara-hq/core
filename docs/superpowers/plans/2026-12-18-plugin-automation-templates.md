# Plugin automation templates Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Plugins can bundle automation templates; a member activates one for themselves (agent + automation in one step); upgrades never change a member's automation silently; an automation can override the org coalescing window.

**Architecture:** A new SDK format (`automations/<name>.json`) parsed by the SDK, checked by the packer and re-checked by the kernel on import, stored per catalog item version, offered in orgs where the plugin is usable, and instantiated by a new kernel service that reuses the agent-from-template writer and the automation create path. Catalog lifecycle hooks (upgrade, off, uninstall) mark or pause the automations.

**Tech Stack:** TypeScript, pnpm, NestJS kernel with Kysely + Postgres (RLS), zod, vitest, Next.js web app with next-intl messages.

**Spec:** `docs/superpowers/specs/2026-12-18-plugin-automation-templates-design.md` (branch `docs/plugin-automation-templates`). Read it first.

## Global Constraints

- Template name `^[a-z0-9][a-z0-9-]{0,63}$`; type name `<plugin>:<name>`; at most 32 templates per plugin.
- Trigger kinds in templates: `event` (types ⊆ the plugin's `permissions.triggers.emit`, source implied = this plugin) or `cron`; never `once`. `mode` is `new` or `subject`; `subject` requires an event trigger.
- `grants` only name tools of this plugin's extension or of a connector template it bundles; `network:<host>` grants are refused.
- `coalesceSeconds` ∈ [1, `automations.coalesceSecondsCap`]; effective value = `min(automation ?? org, cap)`.
- Installing/enabling a plugin creates nothing; activation is a separate member action; a member has at most one active automation per template.
- Template upgrades only set `template_update = 'available'`; nothing is applied automatically; grants added by an update are approved in the apply step.
- Pause reasons `template_removed` / `plugin_off`; `plugin_off` automations that were active resume when the plugin is usable again.
- Next migration number 0288 (`packages/kernel/src/migrations/`), rules in `.agents/skills/writing-migrations/SKILL.md`.
- English code and docs; UI strings in `apps/web/messages/en.json` and `zh.json`.
- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.

## Spec corrections found while planning (already applied to the spec)

1. Filter facts are only known at runtime (`TriggerSource.events()`), so import checks `types ⊆ permissions.triggers.emit` only; filter facts are checked at activation by the existing `checkEventTrigger`.
2. Template storage: one nullable-free column `catalog_item_versions.automation_templates jsonb not null default '[]'` (parsed templates + per-template hash) in the same migration; still no new table.
3. Event delivery (`events/deliver.ts:84`, `events/dispatcher.ts:370`) and the active cap (`store.ts:343 countActive`) only consider `origin = 'person'`; they must include `'plugin'`.

## Review Focus

- A template whose referenced agent template is removed by an upgrade while the automation template stays → automation keeps its existing agent; `templateUpdate` is marked only if the automation template hash changed (test in Task 8).
- Two members activating the same template, and one member activating twice concurrently → each member gets one automation; the second concurrent call fails with a clear conflict, no half-created agent (test in Task 6).
- Plugin turned off, then member manually paused it, then plugin turned on → stays paused (only `plugin_off` pauses auto-resume) (test in Task 8).
- Template with `coalesceSeconds` above the deployment cap → import accepts, effective value clamps to the cap (test in Task 4).
- Activation preview hash stale (template upgraded between preview and confirm) → 409, nothing written (test in Task 6).

---

### Task 1: SDK format and parser

**Files:**
- Create: `packages/plugin-sdk/src/automation-template.ts`, `packages/plugin-sdk/test/automation-template.test.ts`, `packages/plugin-sdk/agent-docs/automation-templates.md`, `.changeset/<name>.md`
- Modify: `packages/plugin-sdk/src/index.ts`, `packages/plugin-sdk/src/plugin-manifest.ts` (doc comment :55–70, `PLUGIN_MANIFEST_LIMITS` :87, `PluginManifest` :172–195, field schemas ~:473–494, duplicate-path checks :522–550), `packages/plugin-sdk/api/plugin-sdk.api.md` (generated)

**Interfaces:**
- Produces:
  - `type AutomationTemplate = { name: string; title: LocalizedText; description: LocalizedText; agent: string; prompt: string; trigger: { kind: "event"; types: string[]; filter: AutomationFilter[] } | { kind: "cron"; expr: string }; mode: "new" | "subject"; grants: { toolKey: string; connector?: string }[]; unattendedAsk?: <same union as automations>; coalesceSeconds?: number }`
  - `AUTOMATION_TEMPLATE_LIMITS = { perPlugin: 32, nameRe: /^[a-z0-9][a-z0-9-]{0,63}$/ }`
  - `parseAutomationTemplate(text: string): { template: AutomationTemplate } | { errors: string[] }` — shape-only checks (cross-references are Task 2/3).
  - `automationTemplateHash(t: AutomationTemplate): string` — sha256 of canonical JSON.
  - Manifest field `automations?: string[]`; omitted = scan `automations/*.json`.

- [ ] **Step 1:** Write failing tests: valid template parses; `once` trigger rejected; `mode:"subject"` with cron rejected; `network:` toolKey rejected; bad name rejected; prompt over the `AutomationCreateBody.prompt` limit rejected; `coalesceSeconds: 0` rejected; hash stable under key reordering.
- [ ] **Step 2:** `pnpm exec vitest run packages/plugin-sdk/test/automation-template.test.ts` → FAIL (module missing).
- [ ] **Step 3:** Implement with zod mirroring `agent-template.ts` (:100, :236, :278); add the manifest field and duplicate-path check; export from `index.ts`.
- [ ] **Step 4:** Tests pass; `pnpm gen:sdk-api`, `pnpm gen:agent-docs`; write `agent-docs/automation-templates.md` (format, rules, activation is member-side); add a minor changeset for `@capybara-hq/plugin-sdk`.
- [ ] **Step 5:** `pnpm check:agent-docs && pnpm check:api-changeset --base origin/main` pass; commit `feat(plugin-sdk): automation template format`.

### Task 2: Packer and `capybara-plugin check`

**Files:**
- Modify: `packages/plugin-tools/src/pack/pack.ts` (`contentFiles()` :417, agents scan :472–492)
- Test: `packages/plugin-tools/test/pack-automations.test.ts`

**Interfaces:**
- Consumes: Task 1 parser.
- Produces: `crossCheckAutomationTemplates(templates, ctx: { agentNames: Set<string>; emitTypes: Set<string>; ownToolKeys: Set<string>; connectorTemplateIds: Set<string> }): string[]` exported from `@capybara-hq/plugin-sdk` (in `automation-template.ts`) so the kernel reuses it in Task 3.

- [ ] **Step 1:** Failing tests on fixture plugins: unknown `agent`; event type not in `permissions.triggers.emit`; grant on a foreign tool; grant `connector` not a bundled template id; 33 templates; valid plugin packs and the pack lists `automations/*.json`.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Scan/parse in `contentFiles`, then `crossCheckAutomationTemplates`; errors fail the pack like agent template errors.
- [ ] **Step 4:** Run → PASS; `pnpm typecheck`.
- [ ] **Step 5:** Commit `feat(plugin-tools): pack and check automation templates`.

### Task 3: Migration, kernel import, review and storage

**Files:**
- Create: `packages/kernel/src/migrations/0288_plugin_automation_templates.sql`
- Modify: `packages/kernel/src/db/kernel-schema.ts` (`AutomationsTable` :2340, `catalog_item_versions` :3439), `packages/kernel/src/catalog/plugin-package.ts` (:127, :543–562), `packages/kernel/src/catalog/plugin-import.ts` (`PluginReview` :351, `checkContent` :2159, `pluginReviewHash` :2569, `assertCustomContent` :2719), the writer of `catalog_item_versions`
- Test: `packages/kernel/test/catalog/plugin-automation-templates.import.test.ts`

**Interfaces:**
- Produces: `PluginContents.automationTemplates: { template: AutomationTemplate; hash: string }[]`; `PluginReview.automationTemplates: { name; trigger; mode; prompt; grants; coalesceSeconds?; hash }[]`; column `catalog_item_versions.automation_templates`; automations columns `template_ref jsonb` (`{ plugin, name, version, hash }`), `template_update text` (`'available'` | null), `coalesce_seconds integer`; origin `'plugin'`; pause reasons `template_removed`, `plugin_off`; partial unique index one row per `(org_id, principal account, template_ref->>'plugin', template_ref->>'name')` where `origin = 'plugin'`.

- [ ] **Step 1:** Write the migration: drop/re-add `automations_origin_check` (0189:92–95) and `automations_pause_reason_check` (0188:59) with the new values; add the columns with checks (`template_update in ('available')`, `coalesce_seconds >= 1`); add the unique index; add `catalog_item_versions.automation_templates`. No RLS change (tables already have policies). Update Kysely types and TS unions (`types.ts` :30, :47–58).
- [ ] **Step 2:** Failing integration tests: import rejects undeclared event type, foreign agent, foreign tool (kernel is the authority even if the packer was bypassed); review lists templates; changing only a template prompt changes the review hash; org upload with templates is accepted.
- [ ] **Step 3:** Run `pnpm exec vitest run packages/kernel/test/catalog/plugin-automation-templates.import.test.ts` → FAIL.
- [ ] **Step 4:** Read/parse in `readPluginPackage`, cross-check with Task 2's function (own tool keys from the extension's declared tools), add to review and hash, persist on the version row.
- [ ] **Step 5:** Run → PASS; `pnpm check` (migration checks) passes; commit `feat(kernel): import and store plugin automation templates`.

### Task 4: Per-automation coalescing

**Files:**
- Modify: `packages/kernel/src/automations/automations.schemas.ts` (:88, :110, DTOs :175/:179), `store.ts` (:15–38, :103), `automations.service.ts` (create :383, update), `events/deliver.ts` (:113, :129), `events/dispatcher.ts` (:244, :280), `effective-settings.ts` (:39)
- Test: `packages/kernel/test/automations/coalesce-override.test.ts`

**Interfaces:**
- Produces: `effectiveCoalesceSeconds(automation: { coalesceSeconds: number | null }, org: number, cap: number): number` in `effective-settings.ts`; body/DTO field `coalesceSeconds?: number | null`.

- [ ] **Step 1:** Failing tests: unit `effectiveCoalesceSeconds({coalesceSeconds:1}, 30, 300) === 1`, `({null},30,300) === 30`, `({600},30,300) === 300`; integration: an automation with `coalesceSeconds: 1` gets its delivery job `runAt = now + 1000` while a sibling without it gets the org 30 s; create/update bodies accept and return the field; value 0 rejected.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement; `deliverEvent` computes the window per live automation (staleness check at :113 uses the same value). Add the unit test file to `packages/kernel/test/unit-tests.json`.
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `feat(automations): per-automation coalescing window`.

### Task 5: Plugin-origin automations fire and count

**Files:**
- Modify: `events/deliver.ts:84`, `events/dispatcher.ts:370` (`candidates()`), `automations/store.ts:343` (`countActive`)
- Test: `packages/kernel/test/automations/plugin-origin.dispatch.test.ts`

- [ ] **Step 1:** Failing tests: an automation row with `origin='plugin'` and an event trigger receives an undirected event from its source; it counts toward the member's active cap; `acceptance` behaviour unchanged.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Change the three filters to `origin in ('person','plugin')`.
- [ ] **Step 4:** Run this file plus `packages/kernel/test/automations/dispatch.test.ts` and `acceptance.test.ts` → PASS.
- [ ] **Step 5:** Commit `fix(automations): plugin-origin automations are dispatched and counted`.

### Task 6: Offer, preview and activate

**Files:**
- Create: `packages/kernel/src/automations/templates.service.ts`, `templates.controller.ts` (or routes on the existing automations controller), `templates.schemas.ts`
- Modify: `automations.service.ts` (`create` gains an internal variant accepting `origin` + `templateRef`), `agents/from-template.service.ts` (expose the post-commit pending-connector step as a callable)
- Test: `packages/kernel/test/automations/templates.http.test.ts`

**Interfaces:**
- Consumes: `pluginUsable(db, orgId, itemId)` (`catalog/scope-state.ts:17`), `AgentsFromTemplate.preview` (:109), `agents.service.ts createFromTemplate` (:593), `AutomationsService` create path (:383) and `resolveGrants` (:1711), `checkEventTrigger` (:1003).
- Produces:
  - `GET /automations/templates` → `{ plugin, name, title, description, trigger, mode, grants, coalesceSeconds?, hash, activeAutomationId? }[]` (only plugins usable in the org).
  - `POST /automations/templates/preview` body `{ plugin, name, agent: { kind: "new" } | { kind: "existing"; agentId } }` → `{ agentPreview?, grants, trigger, prompt, coalesceSeconds?, previewHash }` where `previewHash` covers template hash + agent preview hash.
  - `POST /automations/templates/activate` body `{ plugin, name, agent, previewHash, timeZone? }` → `Automation`; one `@Transactional()` write: create agent (if new) via `createFromTemplate`, then the automation with `origin='plugin'`, `templateRef`, grants approved as `{ approvedBy: "session" }`; pending-connector request opened after commit.

- [ ] **Step 1:** Failing tests: list hides templates of plugins off in the org; preview → activate creates agent + automation with provenance (`created_from_template_*`, `template_ref`); activate with existing agent creates only the automation; stale `previewHash` → 409 and no rows; second activation of the same template by the same member → 409 with the existing automation id; two members each get their own; filter with an undeclared fact rejected by `checkEventTrigger`; failure after agent insert rolls back the agent.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement. Error codes are the builder's choice (spec §7); map the unique-index violation to the 409.
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `feat(automations): activate plugin automation templates`.

### Task 7: Template updates (apply / dismiss)

**Files:**
- Modify: `templates.service.ts`, controller
- Test: `packages/kernel/test/automations/template-update.http.test.ts`

**Interfaces:**
- Produces: `GET /automations/:id/template-update` → diff `{ prompt?: [old,new], trigger?: [old,new], grantsAdded: Grant[], grantsRemoved: Grant[], coalesceSeconds?: [old,new], hash }`; `POST /automations/:id/template-update` body `{ action: "apply" | "dismiss", hash }`. Apply overwrites prompt/trigger/mode/coalescing from the template, removes grants the template dropped, adds new grants (session-approved), sets `template_ref.hash/version`, clears `template_update`. Dismiss sets `template_ref.hash` to the new hash and clears `template_update` without other changes. Stale `hash` → 409.

- [ ] **Step 1:** Failing tests: apply with an added grant results in the grant present and `template_update` null; dismiss leaves prompt unchanged; stale hash → 409; non-plugin automation → 404.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `feat(automations): review and apply template updates`.

### Task 8: Catalog lifecycle hooks

**Files:**
- Create: `packages/kernel/src/automations/plugin-lifecycle.ts`
- Modify: `catalog/plugin-upgrade.ts` (`commit()` :1161), `catalog/scope-writer.ts` (`setDisabled` :259, `setOrgSwitch` :288, `replaceScope` :229 — next to the existing `oweProvidersWentOff` calls), `catalog/plugin-install.ts` (`uninstallIn` :1735), `scope-sync.ts` if convergence flips usability
- Test: `packages/kernel/test/automations/plugin-lifecycle.test.ts`

**Interfaces:**
- Produces (all `@Transactional({ propagation: "mandatory" })`, using `pauseTaskIn` from `automations/pause.ts:16` through the outbox):
  - `onTemplatesUpgraded(itemId, plugin, newTemplates: {name, hash}[], version)` — hash differs → `template_update='available'`; name gone → pause `template_removed`.
  - `onPluginUnusable(orgId | "all", itemId)` — pause active plugin automations with `plugin_off`.
  - `onPluginUsable(orgId | "all", itemId)` — resume automations whose `pause_reason = 'plugin_off'` (they were active when paused by definition).

- [ ] **Step 1:** Failing tests: upgrade changing a prompt marks `available` and changes nothing else; upgrade removing a template pauses with `template_removed`; org switch off pauses, on resumes; member-paused automation stays paused through off/on; uninstall pauses with `plugin_off` and deletes nothing; agent template removed but automation template unchanged → no mark.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement and wire the hooks. **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `feat(catalog): pause and mark plugin automations on lifecycle changes`.

### Task 9: Web UI

**Files:**
- Modify: `apps/web/src/app/(app)/automations/view.tsx` (add "From plugins" section), `apps/web/src/components/AutomationForm.tsx` (coalescing field), `apps/web/src/app/(app)/automations/[id]/` (template-update banner + diff sheet, pause-reason labels), `apps/web/src/app/(app)/plugins/[itemId]/view.tsx` (templates list with Activate), `apps/web/messages/en.json`, `zh.json` (namespaces `automations`, `plugins`)
- Create: `apps/web/src/components/AutomationTemplateActivateSheet.tsx`
- Test: follow the existing tests for `AutomationForm` / `AgentTemplateCards`.

- [ ] **Step 1:** Failing component tests: activation sheet shows agent choice (new default / existing), grants, read-only trigger/prompt/coalescing, and posts `previewHash`; banner appears when `templateUpdate === 'available'`; coalescing field validates 1…cap.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement with `packages/design` components only (`docs/design/spec.md`), zh + en strings. **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `feat(web): activate plugin automation templates`.

### Task 10: Whole-branch verification

- [ ] **Step 1:** `pnpm verify --fast` → passes.
- [ ] **Step 2:** End-to-end on a fixture plugin (emit events + one cron template): pack → import → activate → emit an event → run created with the per-automation window. Record the result in the PR description.
- [ ] **Step 3:** Commit any fixes; open the PR against `main`.
