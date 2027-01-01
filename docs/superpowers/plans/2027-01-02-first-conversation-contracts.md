# First conversation contracts implementation plan

2027-01-02 · [#2410](https://github.com/capybara-hq/core/issues/2410) ·
[Design and product recommendations](../specs/2027-01-02-first-conversation-contracts-design.md)

This is the plan for slice one. Review both documents before product changes. Each ID
below is a separately mergeable PR. Use the dependencies for order. The numbered waves
are a conservative merge order. Ship readers before writers, then enable the corresponding
controls. Stop a rollout at a safe boundary if its prerequisites are missing.

## Baseline corrections and integration boundaries

Checked core `af051c501` and the plugins repository's local `origin/main` at `22264375`.
Paths below are relative to `packages/kernel/src` (K), `apps/web/src` (W),
`packages/design/src` (D) or `plugins/local-agents` in the plugins repository (L).

| Check | Consequence for implementation |
| --- | --- |
| W `lib/new-conversation-agent.ts` only sorts. W `components/conversation/NewConversation.tsx` selects the fallback and `lib/agents.ts:setupReady` requires a visible agent. K `orgs/roles.ts` currently gives members create and guests use. | Remove both selection and shell gates. Test a use-only person. Hiding an agent or changing the picker alone fails. |
| K `agents/from-template.service.ts` picks a listed chat model. There is no configured org default in that resolver. | Reuse the resolver and revalidate, with no new admin setting. |
| W `device-choice-helpers.ts:filterDeviceList` returns the full list without target options. L `src/selection.ts` separates visible, ready and launchable. A prior installation or offline preference may remain visible, and unknown login can be launchable. | Missing service does not always hide a computer. Lack of installation evidence can hide it even when online. Base inventory on owner data. |
| K `dial-in/auth.service.ts` already returns device and machine on issue. Replacement returns a predecessor. K `dial-in/relogin.ts` records the successor and clears pending identity columns. | Correlate replacement separately. A generic online transition is insufficient. |
| K `conversations/external/external-first-message.ts:externalRequestHash` hashes only requests carrying a location reference or project binding. | Extend first-send collision checks to explicit local device picks without either proof. |
| K `ui/views.ts` returns a review hint only on a specific completed error. K `device-access/host-intents.ts:decide` owes a bound start check even on denial. | Handle detached setup, stale review and denied wakes. The reported double approval cause remains unproven. Reproduce before attributing it. |
| K `conversations/queue.service.ts:editIn` locks the item alone. `removeIn` and `sendNowIn` lock the conversation first. `addIn` uses max live position plus one. | Fix lock order. Position can be reused and is unsuitable as identity or version. A removed client ID needs a receipt. |
| K `conversations/external/service/writes.ts` records interactive enrollment conditionally. `send-window.ts` uses event time plus ten minutes. L `daemon/drivers/codex.ts` can fall back after an explicit RPC refusal. | No blanket promise for first launches, arbitrary offline inputs or steer success. |
| K `conversations/native-actions.ts` collapses root and category for owned chats. K `tools/approvals/records.ts:canHandle` also admits eligible non-initiators by role. | Neither counting labels nor summing loaded rows yields actionable totals. |

Recheck the following unmerged work immediately before each web branch. Keep these
changes out of the contract PRs. Integrate the actual merged behavior before changing
their files. Never replace a fix with an earlier main copy.

| Branch reviewed | Shared files and ownership |
| --- | --- |
| `kettu/1-p01-s03-i02` at `d82166ac0` | It owns stop reachability and subtree scope, uncertain send reconciliation and post-submit typing. Base W1–W3 on its `ComposerBar.tsx`, `NewConversation.tsx`, `PendingBubbles.tsx`, `new-conversation/useFirstSend.ts`, `conversation-view/useMessageRecovery.ts`, `first-message-attempt.ts`, D `conversation/composer.tsx` and tests. Keep the pending receipt cache separate from unsent drafts. |
| `kettu/1-p02-p03-m04` at `2672850ba` | It owns approval detail, resume revalidation and compact decisions in W `ApprovalCard.tsx`, `ExternalRequestCard.tsx`, `app/(app)/inbox/` and D `conversation/hitl/`. W2 and W4 consume these surfaces. Keep complete command evidence and refusal of incomplete approvals with the separate P10 work. |
| `kettu/1-u03` at `89a8129eb` | It owns activation, IME, Escape, focus restoration, palette and composer menus in D `controls/`, `overlays/` and `conversation/`. Use those primitives after merge. Repeat nested overlay, search reload and touch tests. |

Serialize edits to `docs/design/spec.md`, W's two message catalogs, D
`i18n/{en,zh}-features.ts`, shell routes, DTOs, error and exclusion registries,
`db/kernel-schema.ts`, migration numbers and test lists. Assign each to the PR that
uses it and rebase the next writer. No dependency on another worktree's uncommitted files.

## Order and effort

S means a focused change, M spans an interface and its callers, L covers a trust
boundary or multiple runtime components. These are relative sizes, not calendar dates.
Split oversized PRs at the indicated reader/writer boundary, keeping each green.

| Wave | PR and owner | Requires | Risk | Size |
| --- | --- | --- | --- | --- |
| 1 | N1 · kernel device policy | Design | High | L |
| 1 | L1 · SDK contract | Design | High | M |
| 2 | A1 · kernel agent identity | N1 | High | M |
| 2 | L2 · core external events | L1 | High | M |
| 3 | A2 · kernel direct chat and lists | A1 | High | M |
| 3 | L3 · plugin driver reports | L2 and released SDK | High | M |
| 4 | C1 · kernel login and review | A2 for shared migrations | High | M |
| 4 | C2 · device login UX | Design | High | S |
| 4 | C3 · plugin discovery | L3 for shared daemon files | High | M |
| 5 | Q1 · kernel queue storage and claims | A2, C1 | High | L |
| 6 | Q2 · kernel submission API | Q1 | High | M |
| 7 | N2 · kernel continuation | N1, Q2, C1 | High | M |
| 8 | S1 · kernel action count | A2, C1 | High | M |
| 9 | S2 · kernel pins | A2, S1 for shared files | High | S |
| 10 | W1 · web composer and identity | A2, N1, Q2 and step one | Normal | M |
| 11 | W2 · web connection and continuation | W1, N2, C1–C3 | High | L |
| 12 | W3 · web queue and delivery | W1, Q2, L3 | Normal | M |
| 13 | W4 · web sidebar and search | W1, S1, S2 | Normal | M |

The main cost of direct chat is keeping internal identity out of public surfaces.
No-computer enforcement and connection each require independent trust review. Native
queue effort concentrates in references and races. L1–L3 are solely for truthful local
feedback. The unified local editable queue remains in slice two.

## PR checklists

Start each task with a failing focused test. Name new test files in the matching
package's test directory. The assertions below define done for the owner.

### N1 · Persist and enforce placement

- [ ] Add `NNNN_conversation_device_policy.sql` and schema types. Update K
  `devices/conversation-devices.ts`, `conversations/{permission-profiles.controller,permission-profiles.schemas,permission-profiles.service,service/create}.ts`
  and `conversations/external/service/{targets,create}.ts`. Implement policy validation, preview,
  binding fence and request hash. Preserve historical automatic and selected behavior.
- [ ] Trace K `sandbox/`, `device-access/device-access.service.ts`, `runtime/subagents/`,
  `background/`, `tools/`, `platform/ops/` and deferred jobs. Apply the root guard at
  discovery, preflight and actual admission. Preserve lineage through wakes.
- [ ] Add `conversations/no-computer.http.test.ts` and a dual-replica counterpart.
  Assert zero provisioning, probe, bind or device dispatch despite defaults, location
  forgery, stale tool lists, grants, child, indirect Platform calls and delayed tasks.
  Ordinary authorized connector and library file succeed. Reject project references.
  Verify old IM behavior and a missing selected device.

### L1–L3 · Observe actual local sends

- [ ] **L1** owns `packages/plugin-sdk/src/conversation-target{.ts,/contract.ts,/external-events.ts}`.
  Add optional `busyBehavior: next_turn | steer_or_next` and explicit interrupt support,
  plus the bounded input event from section 4. Test strict shapes, unknown actions,
  wrong identifiers and omitted capabilities. Update exhaustive consumers as needed
  to keep the build green. Generate the report and SDK changeset.
- [ ] **L2** owns K `conversations/external/service/{targets,mirror,writes,delivery}.ts`,
  `conversations/{events,service/read}.ts`, isolated target validation and device relay
  consumers. Project capabilities and matched evidence without touching cursor or stop
  authority. Use fake targets in `extensions/isolated-conversation-target.test.ts`
  and `conversations/external-conversations.test.ts`. Test malformed, late, duplicate,
  wrong tree, revoked admission, missing reports and stop before acknowledgement.
- [ ] **L3** owns L `src/target.ts`, `daemon/{protocol,events,sessions/dispatch}.ts`
  and `daemon/drivers/{base,codex}.ts`. Upgrade SDK pin and require compatible consumers.
  Test `test/target.test.ts` and driver suites with busy Claude Code, ACP, confirmed
  Codex steer, refused steer, missing active ID, timeout, resume, explicit interrupt,
  process loss and completion before acknowledgement. No fallback on ambiguity.

### A1–A2 · Native direct identity

- [ ] **A1** adds `NNNN_direct_agent.sql`, K `agents/{agent-lookup,service/mutations,service/lifecycle}.ts`,
  `orgs/offboarding.ts`, `runtime/plugin-context.service.ts` and tool filters.
  Provide internal get-or-create and explicit public exclusion. Keep normal callers
  unchanged. Test org owner departure, concurrent provisioning, reserved-ID attempts,
  admin and token paths, version creation and memory denial including children.
- [ ] **A2** owns K `agents/{readiness.service,from-template.service}.ts`,
  `tools/mentionable-connectors.ts`, `conversations/{permission-profiles.controller,service/create,service/lists,service/read,conversation-lists,conversations.schemas}.ts`
  and `platform/ops/conversations.ops.ts`. Expose the draft read, direct first message,
  entry projection, filters and safe search facets. Test new and populated orgs, a
  use-only user, stale model, two identical first sends and changed-payload conflict.
  Extend `conversation-groups.http.test.ts` and `conversation-search.http.test.ts`
  with identical names, pagination, archived results, device-bound direct and unbound Bot.
  Test two people sharing a Bot and switching orgs with unrelated grants and memory.

### C1–C3 · Connect and discover

- [ ] **C1** adds `NNNN_device_relogin_link.sql`, K `dial-in/{auth.controller,auth.service,auth-service/confirm-tx,relogin}.ts`,
  `devices/devices.controller.ts`, `device-access/{host-intents,host-decisions.controller}.ts`,
  `ui/views.ts` and `conversations/external/{local-start-reviews,service/delivery-local}.ts`.
  Update K `conversations/external/{external-first-message,service/create}.ts` and
  `conversations/permission-profiles.controller.ts` for launch placement and hashes.
  Add the link result and exact owner evidence. Validate current revision before grant.
  Test simultaneous logins, wrong owner, expired or superseded predecessor, heartbeat
  before handshake, detached setup, identical vs replaced digest, denial and two
  replicas approving once. Assert one placement and one original input after restart.
- [ ] **C2** adjusts `packages/device/src/commands/login.ts`. In `login.test.ts` and
  `relogin.test.ts` fake browser, prompts and enrollment. Assert ordering, default no,
  cancellation, noninteractive behavior and no elevated permissions from replacement
  or recovery. Keep the login protocol and existing service protections.
- [ ] **C3** extends L `src/{page-types,page-actions,page-views,refresh,selection,store}.ts`,
  `daemon/{main,protocol}.ts` and plugin migration for scan placement. Produce scoped
  status and reason codes, preserve visibility preferences and coalesce rescans. Test
  `page.test.ts`, `target.test.ts` and service fixtures with absent tools, unknown login,
  permission off, stale scan, relogin, restart, directory collision, disabled plugin
  and rapid double activation. Passive reads must never call ensure.

### Q1–Q2 · Native queue

- [ ] **Q1** adds `NNNN_conversation_submissions.sql` and updates K
  `conversations/{queue,queue.service,service/messages,service/tokens,service/types}.ts`,
  `runtime/run-queue/{queries,ensure}.ts`, pause transitions and `orgs/offboarding.ts`.
  Extract common preparation and message building. Install receipt and version handling
  for all item writers before enabling user enqueue. Test `queue.dual.test.ts`,
  `queue-skill.http.test.ts` and `runtime/run-queue-outbox.test.ts`. Race claim, edit,
  remove, send-now, revocation, stop, resume and rollback. Preserve automation skip,
  fork boundary, old items, held wakes and one event per consumed message.
- [ ] **Q2** owns K `conversations/{conversations.controller,conversations.controller-dtos,conversations.schemas,conversations.service,queue.service}.ts`
  and `platform/exclusions/conversations-and-files.ts`. Replace the obsolete queue
  exclusion reasons. Implement section 4 and test `queue.http.test.ts`,
  `inline-tokens-send.test.ts`, `conversation-refs-send.test.ts` and
  `project-files-send.test.ts`. Verify idle double send, three busy sends, FIFO,
  pause, cap, edit conflict, removed-ID retry, stale run and question skip only on
  supplement. Compare direct and dequeued event payloads with repeated mentions,
  connector resources, files, changed project, selection and revoked source access.

### N2 · Connect and continue

- [ ] Add the activation sequence migration and K `conversations/service/connect-and-continue.ts`,
  controller, `permission-profiles.service.ts`, `devices/conversation-devices.ts`
  and root admission checks. Consume Q1 receipts. Test a stopped run with late child
  wake, simultaneous attachment and queued send, changed path, two devices, denial,
  duplicate continuation after response loss and unchanged original event bytes.
  Only a new authorized trigger may use the device.

### S1–S2 · Sidebar reads and writes

- [ ] **S1** adds K `conversations/action-summary.ts` and controller. Share eligibility
  with `native-actions.ts`, `list-actions.ts`, `external/{external-actions,local-start-reviews}.ts`,
  `tools/{approvals/records,approvals/decide-tx,questions.service}.ts`. Test more than
  one page of groups, more than five rows per group, two same-kind asks per child,
  secure input, escalation on another person's chat, self-approval, revoked access,
  duplicate inbox items, watching, expired, answered and disconnected local decisions.
  Compare every counted destination with the actual decision authorization.
- [ ] **S2** adds `NNNN_sidebar_pins.sql`, K `conversations/sidebar-pins.ts`,
  controller, list projection and offboarding cleanup. Test CAS across tabs, stable
  order, archive/restore, deletion, private Bot becoming hidden, removed membership,
  cross-org IDs, two users and pagination with no duplicated or leaked results.

### W1–W4 · Integrate in order

- [ ] **W1** updates W `lib/{agents,new-conversation-agent,devices}.ts`,
  `components/shell/{AppFrame,setup}.tsx`, `components/conversation/{NewConversation.tsx,useDraftLocation.ts,new-conversation/useFirstSend.ts}`
  and `lib/query/conversation.ts`. Test `setup-layout.test.tsx` and
  `new-conversation-page.test.tsx` for no Bot, no model, denied settings route,
  stale executor, no implicit device and local access without a platform model.
  Teach all send consumers to distinguish queued acceptance from a posted event.
- [ ] **W2** joins W `app/(auth)/devices/link/view.tsx`, `lib/{devices,ui}.ts`,
  `components/OwnerSections.tsx`, `components/conversation/{device-choice-helpers,composer/draft}.ts`
  and the original message action. Extend `device-link-page.test.tsx`,
  `device-approvals.test.tsx`, `local-start-review.test.tsx` and
  `conversation-page.test.tsx`. Reproduce invalidation before submit. Test explicit
  setup only, cancel, storage failure, return across remounts, different browser,
  lost response, fresh queries, same-name paths and two tabs deciding.
- [ ] **W3** updates W `components/conversation/{PendingBubbles,ComposerBar}.tsx`,
  `conversation-view/{useConversationActions,useMessageRecovery}.ts`, `useConversation.ts`,
  `lib/timeline-external.ts` and D `conversation/composer.tsx`. Extend
  `queue-leftovers.test.tsx`, `conversation-interjections.test.tsx` and stop tests.
  Cover claim during editing, failed save, take-back into occupied composer, stale
  retries, lost event stream, offline countdown, uncertain receipt and real driver
  evidence. No editable local queue or hidden Stop.
- [ ] **W4** updates W `components/shell/{conversations.tsx,use-sidebar-lists.ts,nav.tsx}`,
  `lib/query/shell.ts`, conversation history and D `shell/sidebar-conversations.tsx`.
  Extend `sidebar-conversations.test.tsx`, `conversation-history.test.tsx` and palette
  tests for archive, paging, exact totals, stale destinations, focus and pin rollback.

## Integration and release gates

- Allocate migration numbers at merge. Check up from a populated database and a clean
  install, schema drift, enforced two-org isolation and dual replicas. Give each high
  risk PR independent review. For each HTTP change update shared schemas, Platform
  parity and the web response types in that PR. Keep interactive sends, owner setup
  and personal UI state excluded with explicit reasons. Use fakes in core.
- Before enabling new writes, deploy enforcing kernels and workers everywhere.
  In particular an older worker could auto-bind, skip reference checks or expose a
  reserved agent. Use separate reader and activation releases. Keep affected writes
  unavailable on mixed versions and drain old workers first. After activation roll
  forward with enforcement intact. Disabling a UI never undoes policy or logged events.
- Run targeted Vitest files from the root, update unit/container manifests, replay
  fixtures, lint, typecheck, build and fast verification. Check migrations, org
  filters, Platform ops, web API parity, web UI, i18n, SDK API and changesets.
  Include image changesets on the CLI and package changesets for device and SDK.
  Run plugin checks in its own repository with the released SDK.
- Test both languages, compact/medium/expanded, light/dark, keyboard, touch and IME.
  Review mockups before layout work. Use fidelity dimensions and skeleton alignment
  with shared fixtures. Update visual references only through their workflows.
- On authorized test installations exercise a use-only first reply with no computer,
  a remote connector, deliberate continuation, a fresh Codex and Claude Code reply
  (target at most five clicks after login, excluding tool approvals), and declined
  setup without text loss. Repeat with two tabs, stop while typing, revoke a queued
  reference, reconnect before and after expiry, answer from mobile and find archived
  work by title. Check durable outcomes separately from visual comparisons.
