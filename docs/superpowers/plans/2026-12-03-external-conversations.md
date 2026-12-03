# External conversations Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A conversation whose other side is an extension (a "conversation target", such as a
local agent on the person's machine): picked on the new conversation page like an agent, listed in
the sidebar, rendered by the standard conversation page from mirrored events, written to through
the composer, and deleted, archived, searched and `@` mentioned like a chat conversation.

**Architecture:** A new extension point `conversation-target@1` (multi, brokered, org-scoped) lists
targets and receives start / send / answer / stop / deleted calls through outbox jobs. A new
conversation kind `external` (no agent; `external` jsonb names extension and target) has no runs;
the extension mirrors its side into the conversation log with `ctx.conversations.appendExternal`
(`external_*` events, not model-visible) and streams partial text as a live hint. The web picks
targets on the new conversation page and renders `external_*` events with existing design
components.

**Tech Stack:** TypeScript, NestJS kernel, Kysely/PG, BullMQ outbox, Next.js web on
`@capybara-hq/design`, Vitest.

**Spec:** `docs/superpowers/specs/2026-12-01-local-agents-design.md` (Part 2; calls 6, 7, 10a, 11).
Plan 2 of 5; plan 1 (host device services, PR #1271) is the base. Plans 3 (the `local-agents`
plugin), 4 (peers) and 5 (approval contract, quotas) follow.

## Global Constraints

- Kind `external`: `agent_id IS NULL` and `external IS NOT NULL`; every other kind keeps
  `agent_id IS NOT NULL` (one CHECK).
- `external` jsonb: `{ extension: string, targetKey: string, label: string }`; `external_state`:
  `running | waiting | idle | ended` (default `idle`).
- `external_*` events are not model-visible (no `DriftReason`), never replayed or evaluated; an
  external conversation never gets a run, a title job, compaction, prompt suggestions or retention
  deletion different from chat (retention treats it as chat).
- Title at creation: the first prompt cut to 80 characters, `title_source = 'generated'`; no model
  is called for it.
- An external conversation is readable, listable and writable only by its owner, and only while
  the extension serves `conversation-target@1` in the org (`PointDefaults.serves`).
- Calls to the target (`start`, `send`, `answer`, `stop`, `deleted`) are owed through the outbox
  in the writing transaction, delivered at least once, in order per conversation; job ids are
  deterministic and contain no `:`.
- Partial text is a bus hint (`external_delta`), never stored; completed messages are stored.
- Web: pages built only from `@capybara-hq/design`; reads `defineQuery`, writes `useAppMutation`;
  i18n zh + en (zh: 智能体 / 本地智能体, never 企业 or the Latin `agent`); extension names through
  `lib/extension-label.ts`.
- Layout: only existing design components; any new visual element is shown to the maintainer as a
  mockup before Task 6 starts.
- Public SDK API: `pnpm gen:sdk-api` + changeset; new point: agent docs topic (`pnpm
  gen:agent-docs`).

## Review Focus

1. A target's extension is switched off in the org while its conversations exist: they disappear
   from lists and reads, sends are refused with a clear error, nothing is owed to the disabled
   extension; switched back on, they reappear intact. (Task 4)
2. The person sends three messages quickly while the target is slow: the target receives them in
   order, each once. (Task 3)
3. A replica dies after the conversation row commits but before the target's `start` runs: the
   start still happens once (outbox), and the page shows `idle` until the target appends. (Task 3)
4. Another member of the org opens the conversation URL or `@` mentions it: refused / not offered.
   (Task 4)
5. The extension appends events to a conversation of another extension, or of another org: refused.
   (Task 3)

---

### Task 1: SDK contract `conversation-target@1` and fake target fixture

**Files:**
- Modify: `packages/plugin-sdk/src/extension-point.ts:42-162` (point info + ref constant)
- Create: `packages/plugin-sdk/src/conversation-target.ts` (types), export from `src/index.ts`
- Modify: `packages/plugin-sdk/src/agents-ctx.ts:69-79` (`ConversationsCtx` additions)
- Create: `packages/plugin-sdk/agent-docs/extension-points/conversation-target.md` (via `pnpm gen:agent-docs`, then contract prose)
- Create: `packages/testing/fixtures/extensions/fake-conversation-target/` (mirror `fake-trigger-source`)
- Modify: `packages/testing/src/fixtures.ts:12-61`, `packages/testing/test/fixtures.test.ts:94`
- Modify: `packages/plugin-sdk/api/plugin-sdk.api.md` (generated); add `.changeset/conversation-target-sdk.md`
- Test: `packages/plugin-sdk/test/extension-point.test.ts`, `packages/plugin-sdk/test/conversation-target.test.ts` (new)

**Interfaces:**
- Produces:
  - `CONVERSATION_TARGET_EXTENSION_POINT = "conversation-target@1"`; point info `info([1], …, "multi", true, true)`.
  - `interface TargetOption { id: string; label: LocalizedName }`
  - `interface TargetDeviceOptions { deviceId: string; ready: boolean | null; models: TargetOption[]; efforts: string[]; modes: TargetOption[]; defaults: { model?: string; effort?: string; mode?: string } }`
  - `interface ConversationTargetInfo { key: string; label: LocalizedName; description?: LocalizedName; icon?: string; devices: TargetDeviceOptions[] }` (`key` matches `^[a-z0-9][a-z0-9-]{0,62}$`)
  - `interface ConversationTarget {`
    `targets(a: { orgId; accountId; config; signal }): Promise<ConversationTargetInfo[]>;`
    `start(a: { orgId; accountId; conversationId; targetKey; deviceId: string | null; project: { name: string; path: string } | null; model?: string; effort?: string; mode?: string; text: string; messageId: string; config; signal }): Promise<void>;`
    `send(a: { orgId; accountId; conversationId; text: string; messageId: string; interrupt: boolean; config; signal }): Promise<void>;`
    `answer(a: { orgId; accountId; conversationId; requestId: string; optionId: string; config; signal }): Promise<void>;`
    `stop(a: { orgId; accountId; conversationId; config; signal }): Promise<void>;`
    `deleted(a: { orgId; accountId; conversationId; config; signal }): Promise<void> }`
  - `type ExternalEvent =`
    `| { type: "external_message"; payload: { messageId: string; role: "assistant"; text: string } }`
    `| { type: "external_activity"; payload: { activityId: string; title: string; detail?: string; status: "running" | "done" | "failed" } }`
    `| { type: "external_request"; payload: { requestId: string; title: string; detail?: string; options: TargetOption[] } }`
    `| { type: "external_turn"; payload: { state: "ended" | "failed"; error?: string } }`
    (user messages and request answers are written by the kernel, not the extension)
  - Every `ConversationTarget` method also receives `person`: the kernel-issued person handle of
    plan 1 (the `DevicePersonScope` handle form in `packages/plugin-sdk/src/ctx.ts`, minted for
    `accountId`, live only during the call) so the target can reach the person's host services
    (spec call 6); for `start` / `send` / `answer` / `stop` / `deleted` it is bound to the
    conversation's device (`deviceId` above), for `targets` to the account (any of their personal
    devices). Task 3 mints it; a handle used after the call settles is refused (plan 1 rule).
  - `ConversationsCtx` adds `appendExternal(a: { orgId; conversationId; events: ExternalEvent[] }): Promise<void>`, `setExternalState(a: { orgId; conversationId; state: "running" | "waiting" | "idle" | "ended" }): Promise<void>`, `streamExternalText(a: { orgId; conversationId; messageId: string; text: string }): void` (a hint; `text` is the full partial text so far). Limits: at most 50 events per call, `text` and `detail` at most 64 KiB each, titles at most 200 characters — export them as `EXTERNAL_EVENT_LIMITS`.
  - `parseExternalEvents(x: unknown): ExternalEvent[]` (throws `TypeError` naming the field).
  - Fixture `fake-conversation-target`: one target `echo` with one device-less option set; `start` and `send` append `external_message` assistant `"echo: <text>"` then `external_turn` `ended`, setting state `running` then `idle`; `answer` appends an `external_message` `"answered <optionId>"`; records every call for tests (`fakeTargetCalls()`).

- [ ] **Step 1: Failing tests**: `extension-point.test.ts` — the point exists with majors `[1]`, multi, brokered, org-scoped; `conversation-target.test.ts` — `parseExternalEvents` accepts each kind, refuses an unknown type, an over-long title, 51 events.
- [ ] **Step 2: Run** `pnpm exec vitest run packages/plugin-sdk/test/extension-point.test.ts packages/plugin-sdk/test/conversation-target.test.ts` → FAIL.
- [ ] **Step 3: Implement** types, parser, point, ctx declarations; kernel facade stubs in `packages/kernel/src/ctx/create-ctx.ts` that throw `Error("conversation targets are not available yet")` so typecheck passes (Task 3 replaces them); the fixture; `pnpm gen:agent-docs` and write the topic's contract prose (call order, idempotency by `messageId` / `requestId`, mirror rules).
- [ ] **Step 4: Run** the tests, `pnpm gen:sdk-api`, `pnpm typecheck`, `pnpm check:agent-docs`, `pnpm exec vitest run packages/testing/test/fixtures.test.ts` → PASS.
- [ ] **Step 5: Commit** `feat(plugin-sdk): declare conversation-target@1 and external events`.

### Task 2: Kind `external`, its events and the run exclusions

**Files:**
- Create: `packages/kernel/src/migrations/0221_external_conversations.sql` (number: next free at implementation)
- Modify: `packages/kernel/src/db/kernel-schema.ts:477-544,604,616`
- Modify: `packages/kernel/src/conversations/events.ts` (four `external_*` events + `external_user_message` + `external_request_answered`)
- Modify: `packages/kernel/src/runtime/context/build.ts:1342-1423`, `packages/kernel/src/runtime/context/compaction.ts:588`
- Modify: kind mappings `packages/kernel/src/runtime/hook-calls.ts:28`, `runtime/usage-report.ts:429`, `tools/tool-watch.service.ts:177`
- Test: `packages/kernel/test/migrations/0221.test.ts` (new, integration), `packages/kernel/test/conversations/events.test.ts`

**Interfaces:**
- Consumes: Task 1 `ExternalEvent` shapes.
- Produces:
  - Migration: widen `conversations_kind_check` to include `external` (follow `0053_subagents.sql:13-16`, `-- capybara:allow-destructive <reason>`); `ALTER COLUMN agent_id DROP NOT NULL`; `ADD COLUMN IF NOT EXISTS external jsonb`, `external_state text NOT NULL DEFAULT 'idle' CHECK (external_state IN ('running','waiting','idle','ended'))`, `external_delivered_seq bigint NOT NULL DEFAULT 0`; CHECK `conversations_external_shape` as in Global Constraints (`NOT VALID`, then `VALIDATE`), precedent `0077_scope_requests.sql:17-24`.
  - `ConversationKind` adds `"external"`; `ConversationsTable.agent_id: string | null`, `external: ExternalRef | null`, `external_state`, `external_delivered_seq`; `type ExternalRef = { extension: string; targetKey: string; label: string }`.
  - Events: `external_user_message { messageId, text, interrupt: boolean }` (kernel-written, carries a `seq` in payload `deliverySeq: number`), `external_message`, `external_activity`, `external_request`, `external_request_answered { requestId, optionId, byAccountId }`, `external_turn`; each documented "Not model-visible; external conversations have no runs, no DriftReason".
  - Code that reads `agent_id` as non-null and now fails typecheck: fix each site by narrowing to chat/subagent kinds (list them in the report); no behaviour change for existing kinds.

- [ ] **Step 1: Failing tests**: `0221.test.ts` — an external row without `agent_id` inserts; a chat row without `agent_id` is refused; an external row with `agent_id` is refused; `external_state` outside the set is refused. `events.test.ts` — each new event parses; a run-building helper skips them (the existing exhaustive-switch test pattern).
- [ ] **Step 2: Run** `pnpm exec vitest run packages/kernel/test/migrations/0221.test.ts packages/kernel/test/conversations/events.test.ts` → FAIL.
- [ ] **Step 3: Implement**; run `pnpm typecheck` and fix every nullable `agent_id` site.
- [ ] **Step 4: Run** the tests, the zero-drift fixtures (`.agents/skills/replay-evals/SKILL.md` names them), `pnpm check` → PASS.
- [ ] **Step 5: Commit** `feat(kernel): add the external conversation kind and its mirrored events`.

### Task 3: Kernel external conversations: targets, start, send, answer, stop, mirror

**Files:**
- Create: `packages/kernel/src/conversations/external/external-conversations.service.ts` (`@Injectable`)
- Create: `packages/kernel/src/conversations/external/external-calls.processor.ts` (`@Processor`, under WorkerModule)
- Create: `packages/kernel/src/conversations/external/external.schemas.ts`
- Modify: `packages/kernel/src/conversations/permission-profiles.controller.ts:23-99` (first message with `target`)
- Modify: `packages/kernel/src/conversations/conversations.controller.ts:238,726-756` (messages to external; new routes)
- Modify: `packages/kernel/src/conversations/conversations.service.ts:1284-1360` (`markDeleted` owes `deleted`)
- Modify: `packages/kernel/src/infra/outbox/registry.ts`, `packages/kernel/src/ctx/create-ctx.ts:968-986,1528` (replace Task 1 stubs)
- Modify: `packages/kernel/src/runtime/stream.ts:341-384` (bus kind `external_delta` → SSE `event: external_draft`)
- Modify: `packages/kernel/src/platform/exclusions.ts` (new routes)
- Test: `packages/kernel/test/conversations/external-conversations.test.ts` (new, integration)

**Interfaces:**
- Consumes: Task 1 point and ctx shapes; Task 2 columns and events; `PointDefaults.providersFor` / `serves` (`extensions/point-defaults.ts:110,238`); `OutboxService.add` (`infra/outbox/outbox.service.ts:106`); `EventLog.appendIn` / `notify` (`conversations/event-log.ts:238,271`); `devices.forNew` and `bindingFor` (`conversations.service.ts:986`).
- Produces:
  - `GET /api/v1/orgs/:orgId/conversation-targets` → `{ targets: { extension: string; label: string; target: ConversationTargetInfo }[] }` for the caller (each provider's `targets()` with the tools timeout; a failing provider is left out and logged); platform exclusion category `human-only`, reason "lists the person's local agents for the web new conversation page".
  - `FirstMessageBody` accepts exactly one of `agentId` or `target: { extension, targetKey }`; with `target` also `deviceId`, `project`, `model`, `effort`, `mode`, and no `permission` (refused `conversation.target_fields`). Creation inserts `kind = 'external'`, `external`, title (Global Constraints), binds the device and project as chat does, writes `external_user_message` seq 1, owes `start`, returns the conversation like today.
  - `POST …/conversations/:id/messages` on an external conversation accepts `text` (+ `interrupt?: boolean`; other message fields refused `conversation.external_fields`), writes `external_user_message` with the next `deliverySeq`, owes `send`.
  - `POST …/conversations/:id/external-requests/:requestId` `{ optionId }` → writes `external_request_answered` once (a second answer is `409 conversation.request_answered`), owes `answer`; exclusion `human-only`, reason "the person decides a local agent's request".
  - `POST …/conversations/:id/abort` on an external conversation owes `stop` (reuse the existing abort route).
  - Outbox queue `cap-external-calls`, job names `external-start | external-send | external-answer | external-stop | external-deleted`, ids `ext-<call>-<conversationId>-<seq or requestId>`; the processor delivers sends strictly by `deliverySeq` after `external_delivered_seq` (advance it in the same transaction as marking delivered; a later seq waits), refuses to call a provider that no longer serves the point (job fails and retries; after the retry budget it is logged and dropped, the conversation shows `external_turn failed` "The local agent is unavailable").
  - `ctx.conversations.appendExternal`: refused unless the caller provides the point, the conversation is `external` with `external.extension` = caller, in `orgId`; parses with `parseExternalEvents`; appends in one transaction; notifies. `setExternalState` likewise. `streamExternalText` publishes bus `{ kind: "external_delta", messageId, text }` (no storage).
  - `markDeleted` owes `external-deleted` for external conversations, next to `oweConversationDeletedNotice`.
  - Each target call is made with a freshly minted live person handle (Task 1) for the
    conversation's owner and device, ended when the call settles; the `targets` route mints one for
    the caller. Test: `a target call's person handle is refused after the call settles`.

- [ ] **Step 1: Failing tests** (one app, `fake-conversation-target` loaded): `lists the fake target`; `creates an external conversation from the first message and the target echoes`; `three quick sends reach the target in order, once each`; `a start owed before a crash is delivered once` (drive the outbox seam); `answer is accepted once and reaches the target`; `abort owes stop`; `delete owes deleted`; `appendExternal refuses another extension's conversation and another org's`; `streamExternalText reaches the SSE stream as external_draft and is not stored`; `a disabled target refuses sends with conversation.target_unavailable and owes nothing`; `first message refuses permission with a target and target fields with an agent`.
- [ ] **Step 2: Run** `pnpm exec vitest run packages/kernel/test/conversations/external-conversations.test.ts` → FAIL.
- [ ] **Step 3: Implement**; register the error codes in `ERROR_CODES` (`errors.ts`) with zh + en copy in `apps/web/messages`.
- [ ] **Step 4: Run** the test, `pnpm check` (kernel-conventions, outbox-registry, platform-ops, org-filter), `pnpm typecheck` → PASS.
- [ ] **Step 5: Commit** `feat(kernel): run external conversations through conversation targets`.

### Task 4: Lists, access, search, groups, mentions and deletion for external conversations

**Files:**
- Modify: `packages/kernel/src/conversations/conversations.service.ts` (`readable` :1420, `writable` :1407, `listMine` :1455, `listGroups` :1561, `toView` :523, `ConversationView` :93, `readConversationRef` :2606)
- Modify: `packages/kernel/src/conversations/access.ts:36-88`, `conversations/conversation-ref.ts:107`
- Modify: `packages/kernel/src/platform/ops/conversations.ops.ts:30-37,92`
- Test: `packages/kernel/test/conversations/external-lists.test.ts` (new, integration), existing `conversation-groups.http`, `conversation-search.http`, `conversation-ref`, `archive.http`, `ops-conversations` tests

**Interfaces:**
- Consumes: Task 2 columns, Task 3 creation.
- Produces:
  - `ConversationView` gains `kind: "chat" | "external"`, `agentId: string | null`, `external: { extension, targetKey, label, state } | null`.
  - Readable / listed / accessible: chat rules unchanged; external when `account_id` = caller and the extension serves `conversation-target@1` in the org.
  - `listGroups`: external conversations group by `(external.extension, external.targetKey)`; `ConversationGroup` gains `target: { extension, targetKey, label } | null` beside `agent` (exactly one set).
  - Title search covers external titles; archive works unchanged.
  - `readConversationRef` accepts external conversations: `agentName` becomes the target label; turns read `external_user_message` and `external_message` text; the `@` menu lists them.
  - Platform `conversations.list` rows carry `kind` and nullable `agentId`; update the op's description and parity.

- [ ] **Step 1: Failing tests**: `lists, groups and searches external conversations for their owner only`; `hides them while the target is disabled and shows them again after`; `another member gets not_found`; `an @ mention of an external conversation copies its last turns`; `archive and unarchive an external conversation`.
- [ ] **Step 2: Run** `pnpm exec vitest run packages/kernel/test/conversations/external-lists.test.ts` → FAIL.
- [ ] **Step 3: Implement**.
- [ ] **Step 4: Run** the new test and the existing tests listed above, `pnpm check` (web-api-parity, platform-ops) → PASS.
- [ ] **Step 5: Commit** `feat(kernel): list, search and mention external conversations`.

### Task 5: New conversation page lists targets

**Files:**
- Create: `apps/web/src/lib/query/targets.ts` (`conversationTargetsQuery`), add to the `/` prefetch in `apps/web/src/lib/query/routes.ts:230-250,863-869`
- Modify: `apps/web/src/components/conversation/NewConversation.tsx:129-547`, `useSelection.ts:205-388`, `first-message-attempt.ts:24-96`
- Modify: `apps/web/src/lib/conversations.ts:1098-1137` (`FirstMessageRequest` with `target`)
- Modify: `apps/web/messages/{zh,en}.json` (`chat` namespace)
- Test: `apps/web/test/new-conversation-page.test.tsx`, `apps/web/test/first-message-attempt.test.ts`, `apps/web/test/conversations-lib.test.ts`

**Interfaces:**
- Consumes: Task 3 route and `FirstMessageBody`.
- Produces:
  - The agent row shows the person's agents, then the targets (label through `lib/extension-label.ts`, the target's icon or a default), as `AgentRowItem`s with ids `target:<extension>:<targetKey>`.
  - Choosing a target: the device picker lists only the target's devices (locked when one, via `lockedDevicePicker`); the project picker is unchanged (free mode included); the model picker lists the target device's `models`, the effort picker its `efforts`, and the permission picker is replaced, in the same place, by a mode picker over `modes`; defaults from `defaults`; a device whose `ready` is `false` is shown disabled with the readiness hint, `null` is selectable.
  - Send builds `FirstMessageRequest { target, deviceId, project, model, effort, mode, message }`.

- [ ] **Step 1: Failing tests**: `lists targets after agents`; `choosing a target with one device locks the device`; `pickers show the target's models, efforts and modes`; `send posts a target first message`; `a not-ready device is disabled`.
- [ ] **Step 2: Run** `pnpm exec vitest run apps/web/test/new-conversation-page.test.tsx apps/web/test/first-message-attempt.test.ts apps/web/test/conversations-lib.test.ts` → FAIL.
- [ ] **Step 3: Implement** with existing design components only.
- [ ] **Step 4: Run** the tests, `pnpm check:web-ui`, `pnpm check:i18n`, `pnpm check:web-api-parity` → PASS.
- [ ] **Step 5: Commit** `feat(web): pick local agents on the new conversation page`.

### Task 6: Conversation page renders external conversations

Gate: before dispatching, the controller shows the maintainer text mockups of the external
thread (assistant message, activity, request card, turn failure, header state) at expanded,
medium and compact widths, built from existing components, and records the pick.

**Files:**
- Modify: `apps/web/src/lib/conversations.ts:234-760,845-863` (event bodies, `Conversation` fields)
- Modify: `apps/web/src/lib/timeline.ts:415,1302-2484` (map `external_*` events), `apps/web/src/lib/process.ts:45-176,508`, `apps/web/src/lib/stream.ts:38,385,674` (`external_draft`, state from `external_state`)
- Modify: `apps/web/src/components/conversation/ConversationView.tsx:312-574`, `apps/web/src/components/Thread.tsx:555-1010`, `apps/web/src/components/shell/conversations.tsx`
- Modify: `apps/web/messages/{zh,en}.json`
- Test: `apps/web/test/timeline-external.test.ts` (new), `apps/web/test/conversation-page.test.tsx`, `apps/web/test/sidebar-conversations.test.tsx`, `apps/web/test/stream.test.ts`

**Interfaces:**
- Consumes: Task 2 events, Task 3 routes and SSE `external_draft`, Task 4 view fields.
- Produces:
  - Timeline: `external_user_message` → `user` entry; `external_message` → `prose`; `external_activity` → a `tools`-class step showing title, status and detail (activities update by `activityId`); `external_request` → an approval-class entry with one button per option, answered through Task 3's route, shown answered after `external_request_answered`; `external_turn failed` → the existing error divider; `external_draft` → the live draft prose for `messageId`.
  - Running / waiting state from `external_state`; the stop button owes `stop` through the abort route; the composer sends text only (attachments, skills, model switch hidden for external).
  - Header shows the target label and device; sidebar groups external conversations under their target.

- [ ] **Step 1: Failing tests**: `timeline-external` maps each event; `conversation-page` renders an external conversation, answers a request, stops; `stream` applies `external_draft`; `sidebar` groups by target.
- [ ] **Step 2: Run** `pnpm exec vitest run apps/web/test/timeline-external.test.ts apps/web/test/conversation-page.test.tsx apps/web/test/sidebar-conversations.test.tsx apps/web/test/stream.test.ts` → FAIL.
- [ ] **Step 3: Implement** with existing design components only (`check:web-thread-classes` stays green).
- [ ] **Step 4: Run** the tests, `pnpm check:web-ui`, `pnpm check:i18n`, `pnpm check` → PASS.
- [ ] **Step 5: Commit** `feat(web): render external conversations`.

## Waves

- Wave 1: Task 1.
- Wave 2: Task 2 (migration: reviewed alone).
- Wave 3: Task 3 (cross-tenant + multi-replica: reviewed alone).
- Wave 4: Tasks 4 and 5 (disjoint: kernel lists vs web new page; batched review; Task 4's access rules reviewed with care).
- Wave 5: mockup gate, then Task 6.
