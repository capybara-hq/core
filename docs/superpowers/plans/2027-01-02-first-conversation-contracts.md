# First conversation contracts implementation plan

2027-01-02 · [#2410](https://github.com/capybara-hq/core/issues/2410) ·
[Approved direction and API contracts](../specs/2027-01-02-first-conversation-contracts-design.md)

## Four usable increments, twelve PRs

Each checkbox is one independently testable PR. M spans an interface and its callers.
L covers several subsystems or an authority boundary. K means `packages/kernel/src`,
W `apps/web/src`, D `packages/design/src`, plugin paths `plugins/local-agents` in plugins.
Baseline core `af051c501`, plugins `origin/main` at `22264375`. Recheck paths at merge.

Start A1.1, A2.1 reproduction, A3.1, A4.1 and A4.2 in parallel now. A2.2 and A2.3
can proceed independently after the first reproduction exercise. None needs the web
merges. Resolve shared migration numbers, schema, controller DTOs, exclusions and test
lists in merge order. Each PR includes its own guards, call sites, tests and changeset
where required. Integrate A1 as soon as ready. After A1.3 the other three web PRs
can develop in parallel against the shell. Aim to land A2, A3, A4 in order, without
a dependency between them. Rebase composer, shell, fixture and translation edits in turn.

### Web prerequisites for every stage

Wait for #3066 to finish and all four branches below to merge. Use the merged files.

| Branch | Integration obligation |
| --- | --- |
| `kettu/0-2410` | Use V2 references, page fixtures and acceptance lists. Obtain approval for the candidate screens before importing them. |
| `kettu/1-p01-s03-i02` | Preserve subtree Stop, recovery and typing across remounts in `ComposerBar`, `PendingBubbles`, `NewConversation`, `useFirstSend` and `useMessageRecovery`. Keep receipt cache separate from drafts. |
| `kettu/1-p02-p03-m04` | Reuse `ApprovalCard`, `ExternalRequestCard`, inbox and D `conversation/hitl` for compact decisions, complete details and resume checks. |
| `kettu/1-u03` | Use merged D controls, overlays, palette and composer menus. Retest IME, Escape, focus return and touch. |

### A1. Open and chat

- [ ] **A1.1 · K · L · now.** Implement N1 in a device policy migration, `devices/conversation-devices.ts`,
  `conversations/{permission-profiles.service,service/create}.ts`, external creation, sandbox,
  device access, subagents, Platform and background jobs. Test historical auto, deleted
  selection, forged location, late bind vs child wake, stale grants, no probe or dispatch,
  ordinary library and connector success. Review every path to device admission.
- [ ] **A1.2 · K · L · after A1.1.** Add reserved flag/index, provision in `agents/`,
  transfer in `orgs/offboarding.ts`, project in conversation detail, list and groups.
  Update first-message DTO, resolver and hash. Race two org members and duplicate requests.
  Test use without create, no owner, missing model, hidden ID probes, old history, second
  chat after privileged Bot, per-person memory isolation and correct paged group totals.
- [ ] **A1.3 · W/D · L · after A1.2 and web prerequisites.** Replace the fallback in
  `NewConversation.tsx` and the visible-agent gate in `lib/agents.ts`. Build the shell,
  editor, first reply and model recovery. Keep existing device and navigation routes
  usable until their upgrades. Test role-specific entry, remounts, choice loss and first
  send without any Bot or computer. Accept the three A1 pages below.

### A2. Connect and start work

- [ ] **A2.1 · core · M · first reproduce now.** Before changing any approval, use isolated
  fakes and a fresh owner with services allowed locally and no prior decision. Start setup,
  allow once, force owner-section invalidation before submit and after commit, return,
  refresh and send once. Repeat with detached action, relogin and two tabs. Record review
  surface, service digest, intent and decision IDs, status and number of prompts and starts.
  Distinguish repeated grant from changed files, local ceiling, first launch and command
  review. Capture the failing sequence in a test before fixing the responsible layer. If unreproduced, keep
  the trace and regression investigation open. Never suppress a second distinct approval.
  Check K `dial-in/auth.service.ts`, `ui/views.ts`, `device-access/host-intents.ts` and
  `conversations/external/local-start-reviews.ts`. Reuse confirm IDs, coalesce identical reviews, verify
  denied wake, expiry, digest change, stale login and one decision under two replicas.
  Cover local first-send hash without project proof. A rendering fix belongs to A2.4.
- [ ] **A2.2 · device · M · after initial reproduction exercise.** Reorder local prompts in
  `packages/device/src/commands/login.ts`. Fake browser and enrollment in `login.test.ts`
  and `relogin.test.ts`. Verify default off, cancellation, recovery and no wider ceiling.
- [ ] **A2.3 · plugins · M · same prerequisite.** Update `src/{page-actions,page-types,page-views,refresh,selection,store}.ts`.
  Test private status, missing tools, login unknown, startup failure, passive reads, double
  rescan and stale results after restart or relogin. Publish through normal plugin review.
- [ ] **A2.4 · W/D · L · after A1.3, A2.1–3 and web prerequisites.** Join `app/(auth)/devices/link/view.tsx`,
  `OwnerSections.tsx`, `device-choice-helpers.ts` and `composer/draft.ts`. Test two simultaneous
  logins, another browser, replacement, disconnected device, missing plugin, storage failure,
  retry and one trusted review. Start each tool from restored text. Seed a separate draft
  from a no-computer message and cancel without loss. Verify full P10 command evidence
  before enabling Allow. Accept five pages including mobile.

### A3. Busy work and delivery

- [ ] **A3.1 · K · L · now.** Migrate queue rows. Update `conversations/{queue,queue.service,service/messages,service/tokens}.ts`,
  controller, Platform exclusions, `runtime/run-queue/{queries,ensure}.ts` and offboarding.
  Test dual-replica idle race, FIFO, capacity, stop, resume, held wakes, compaction, edit vs
  claim, withdrawn retry through both endpoints, stale supplement and automation accounting.
  Compare direct and queued payloads for all mention kinds, repetition, uploads and skills.
  Revoke between save and dispatch. Assert marker positions, zero leaked content and next turn.
- [ ] **A3.2 · W/D · L · after A1.3, A3.1 and web prerequisites.** Update `ComposerBar`,
  `PendingBubbles`, `useConversationActions`, recovery and `lib/timeline-external.ts`.
  Test unsaved edits, save conflict, occupied editor, lost response, typed Stop, Codex
  fallback, Claude Code, unknown driver, cancel vs claim, expiry, offline and reconnection.
  Accept four pages. Existing local delivery evidence suffices independently of A2.

### A4. Find work

- [ ] **A4.1 · K · M · now.** Share guards with `native-actions.ts`, `tools/approvals/records.ts`,
  questions, external requests and first starts. Test totals beyond loaded groups, two asks
  per child, duplicate notices, role escalation, secure input, self, watcher, expiry, held
  answer, revoked role and standalone setup. Compare every destination to actual eligibility.
- [ ] **A4.2 · K · M · now.** Add pins migration, personal routes and cleanup. Test two tabs,
  two orgs, repeated writes, hidden Bot, archive, deletion and membership removal. A1.2 or
  A4.2, whichever lands second, must test reserved IDs against pins.
- [ ] **A4.3 · W/D · M · after A1.3, A4.1–2 and web prerequisites.** Update `use-sidebar-lists.ts`,
  `lib/query/shell.ts`, D sidebar, history and palette. Test stale deep links, count refresh,
  pin failure, paged title search, restore, keyboard and drawer. Accept both A4 pages.

## Screen inventory and bindings

Each candidate inherits **S**. Narrow pages use the same data behind a drawer.
C and D in routes follow the design. Shared controls are specified once below.
A1 owns shared visuals. A2 activates connection and A4 owns search, action totals and pins.
Keep existing functional destinations until replaced. Use fixture data only in the
catalog. Register mismatches in the [design](../specs/2027-01-02-first-conversation-contracts-design.md#candidate-screen-gaps-for-review) for review before sign-off.

| Key | Elements and sources |
| --- | --- |
| S · frame | Brand and icons from design. Org name, switch and members from session memberships and `/settings/members`. Collapse, reopen, scrim and focus are shell state. New and shortcut reset editor. Automations and plugins use `/automations` and `/plugins`. Account initials and name from session, theme from preferences, settings `/settings/appearance`, computer menu from `GET devices` plus connect. |
| S · find | Search or Cmd+K opens palette. Query `GET conversations?q=` including separate archived search, visible `agents` and allowed routes. Result icon, title, project or type, keyboard highlight, open and empty state from results. Overview badge and waiting strip share `GET me/conversation-actions` total, first summary and arrow destination. Suppress strip for sole current request. |
| S · groups | Pinned label, total and rows from `GET me/sidebar-pins`, toggle via PUT. Bot count, avatar, description and new/edit permissions from `agents`. Bot plus or click selects it. Edit opens the authorized Bot editor. Expand, count and latest time from `conversations?agentId=…&withTotal=true`. Create opens `/agents/new`. Empty hints follow real inventory. |
| S · sessions | Header plus opens new, total sums direct and target totals. `conversations/groups` supplies direct and project labels, rows and continuation. Folder plus/menu seeds validated `conversation-location`. Active highlight from route, title/icon/time from row, unread from read position and `POST C/read-position`, waves/dot/clock/offline from activity, pending actions, queue and lease. Rename save, archive, undo via `PATCH C`, cancel local. Archived count uses `archived=1&withTotal=true`. |
| E · editor | Recipient placeholder and buffered text from draft. Plus opens native upload/library and @ picker for file, projectFile, conversation, connector or resource. Shield and mode use permission preview then `C/permissions` GET/PATCH or target options and `POST C/local-mode`. Model and effort from enabled choices and selection or launch options. Native changes travel in the next message. Send uses first-message, then `C/messages` or native `C/queue` from A3. Stop uses `POST C/abort`. |
| H · home + E | Theme background, greeting from clock and session. Who uses direct-chat, visible Bots and detected targets by device. Where uses none and owner devices. Folder uses `D/projects`, candidates, add and confirm. Recent three icons, titles, activity or time and links from newest visible conversations. |
| T · thread + E | Header icon, title and row menu from `GET C`. Bubbles, timestamp, steps, expand/collapse, authorized details, elapsed and status from `C/events` and `C/stream`. Copy uses clipboard. Strip uses policy, connector availability or device and project. Context ring uses `useComposerUsage` when known. |
| R · review + T | Codex badge, decision status, complete command, expand hidden lines, machine and project from bound request and authorized detail. Reject or allow once via `POST C/external-requests/:requestId` with offered option ID. Scope keys to focused review. |
| P · connection + H | Dialog title, instructions, deployment login command and clipboard feedback. Three marks, owner/device and tool names from confirm, lease, host decisions and setupStatus. Allow and detect uses A2 review and rescan. Later or backdrop closes to saved draft. |

| Stage | Candidate | Inherited controls and specific evidence |
| --- | --- | --- |
| A1 | `a-first.html` | H empty. Cards focus Direct chat, open computer setup and create Bot if permitted. Empty sections use inventory. |
| A1 | `a-nomodel.html` | H empty and same cards. Disabled native send, missing-model chip, warning and role-specific repair from direct-chat. |
| A1 | `a-chat.html` | T with expanded Bot. User, Slack results, channel, count, seconds, answer and copy time from native events. No computer and connectors from permissions. |
| A2 | `a-new.html` | H with explicit Codex, machine and project picks, launch settings, three recent links and selected checks. |
| A2 | `a-connect.html` | P empty home. Signed-in step done, review pending, scan pending. |
| A2 | `ma-connect.html` | P same state. Narrow command copy and touch dismissal retain the draft. |
| A2 | `a-approval.html` | R with preceding user, steps, file edits and explanation from target events. Expanded command, Escape and Cmd+Enter. |
| A2 | `ma-approval.html` | R same history and full command, touch decisions, no shortcut labels. |
| A3 | `a-codex.html` | T with step and diff details, running command, elapsed from turn, matching prior consent, typed draft and separate Stop and Send. |
| A3 | `a-queue.html` | T direct, running status. Two numbered previews from live queue order. Supplement, edit and take-back use send, PATCH and DELETE on the item. |
| A3 | `a-offline.html` | T Claude Code history, unknown progress from lease loss, offline limit banner, pending bubble, remaining time and withdrawal from localSendWaits and cancel. |
| A3 | `ma-offline.html` | Same T and wait evidence, compact machine, mode and effort labels, touch cancel, no assumed usage. |
| A4 | `a-arch.html` | Archive heading and two rows from archived list. Target icon, title, project, time and restore via `PATCH C`. |
| A4 | `ma-side.html` | Open S over live Codex T. All group, status, waiting, search and footer controls above, touch navigation and scrim close. |

## Acceptance and rollout

- After explicit approval register each candidate in `docs/design/reference/src/pages` with a reviewed
  `page-chat-…` ID (`narrow` for mobile), matching `data-ref-block`, `PAGE_FIXTURE` and real
  `/dev/ui/reference/page-chat` block. Reconcile existing IDs first. Start in `UNIMPLEMENTED_PAGES`.
- Every web PR uses V2 and [design §9.10](../../design/spec.md). Run `COMPARE=page-chat pnpm --filter @capybara-hq/web compare`,
  inspect both themes, both locales and touch, keyboard and IME. After independent review and
  maintainer acceptance move each owned ID exactly once into `ACCEPTED_PAGES` in `apps/web/visual/page-acceptance.ts`.
  Run `pnpm --filter @capybara-hq/web visual page-alignment` at 1440×900 and 390×844. Require ordered
  parts, geometry within one CSS pixel and exact typography, colors and radii. Only workflows
  refresh reference and visual PNGs. Resolve gaps before acceptance. Never edit a mock to pass.
- Run targeted Vitest from root, replay before/after, migration and isolation checks, Platform parity,
  web API, i18n, lint, typecheck, build and fast verification. Use fake plugins in core. Test plugins separately.
- Follow [normal upgrades](../../deploy/upgrade.md#how-an-upgrade-runs). Pull images, migrate then bootstrap
  via Compose init or Job, roll API, worker, gateway and web. Upgrade plugins independently. Within
  that rollout drain old A1 readers and writers before reserved identities or protected roots exist,
  and old queue writers and dispatchers before withdrawals or prepared mentions. Otherwise they can
  expose the agent, bind a prohibited device, execute withdrawn work or disclose revoked content.
