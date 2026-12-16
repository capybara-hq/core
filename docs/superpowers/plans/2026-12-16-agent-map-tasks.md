# Composer agent map and tasks implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Open the map from an eligible composer in all four count states and inspect tasks.

**Architecture:** RightArea owns eligibility, counts and hash navigation. Design renders the
button and rows. The existing background panel handles output and actions.

**Tech Stack:** TypeScript, React, TanStack Query, Vitest and Playwright.

**Spec:** [Composer agent map and background tasks](../specs/2026-12-16-agent-map-tasks-design.md)

## Global Constraints

Coordinate with the conversation experience work before implementation. Land shared composer,
RightArea, catalog and style edits in sequence, then refresh fixtures and baselines together.
Paths below use Web for `apps/web/src/components/conversation/` and Design for
`packages/design/src/conversation/`. Run Vitest from the repository root. Commit each green task.

## Review Focus

Check idle roots, transitions during reads, lost Back destinations, child output without a
root event and long localized labels competing with menus. Tasks 1–4 cover these.

### Task 1. Freeze the presentation contract (design owner, normal risk)

- [ ] Update `docs/design/spec.md` §6.16 and AC3, including state lists and token size tables.
  Add empty, tasks-only and mixed states alongside agents-only in `docs/design/reference/src/`
  (`agents-chip.html`, `agent-map.html`, `reference.css`). Include root-only and selectable
  rows. Include unstarted and completed roots. Use fixed design fixtures. Review the diff
  before implementation.
- [ ] In `packages/design/test/{agents-chip,agent-map}.test.tsx` first prove the missing states,
  singular and plural names, one tab stop, Enter and Space selection by id and level-by-level
  Escape with opener focus restored on tree dismissal only. Assert the root's accessible
  completion label is absent before a run and present after success in both locales.
- [ ] Extend Design `agents-chip.tsx` with `taskCount?: number` defaulting to zero. Render the icon
  at zero. In `agent-map.tsx` pass `onOpenTask?(id: string): void` through tree and summary
  to TaskRows. Add `unstarted?: boolean` to AgentMapTreeProps to omit only the root StatusDot.
  Render plain rows without a handler. Hide irrelevant empty branch controls.
  Update `composer.tsx` slot docs, `packages/design/src/i18n.ts` and styles
  `conversation-page.css` and `agent-map.css`. Run both tests with `pnpm exec vitest run`.

### Task 2. Separate map access from child presence (web owner, high risk)

- [ ] Replace the childless hash dismissal test in `apps/web/test/agent-map.test.tsx`.
  Assert zero tree requests on complete empty and task-only logs until open. Test direct hash,
  loading, failure, missing child, close over a panel and reopen. In `apps/web/e2e/agent-map.spec.ts`
  observe a real owner chat without dispatch return HTTP 200, matching root id and empty children.
  If this fails, report the contract gap before proceeding. Never synthesize a tree.
- [ ] In Web `AgentMap.tsx` pass unstarted for an idle root with null startedAt and finishedAt.
  Keep active states and child mapping intact. Test a fresh chat and a successful run through
  both cold hash and button opens. Inspect the root's accessible label and lack of a button.
- [ ] In Web `RightArea.tsx` use `p.root === true` for the slot and dialog. Clear only resolved
  denied hashes. Keep child links conditional. In `apps/web/src/lib/subagents.ts` give
  `useAgentTree` owner eligibility as enabled and an authorized map target as open. Activate on
  `enabled && (open || (dispatched && hasSubagents))` with hasSubagents passed from RightArea.
  Guard refresh effects and cancel obsolete timers. Preserve existing route and wait gates.
- [ ] In the same hook track the latest root run_started, run_finished, run_failed or run_aborted
  sequence. Seed on open. Only a newer sequence while eligible and open requests a refresh.
  Share the existing query. If already fetching, record one pending refresh for that key and
  drain it once idle, clearing it before the read. Reset on close, key change or lost access.
- [ ] In `apps/web/test/agent-tree-refresh.test.tsx` hold a childless running response and
  finish the run before releasing it. Assert one follow-up and updated status and tokens
  without reopening. Repeat with finish after resolution. Cover start, failure, abort,
  coalesced events, close or revoked access before release and no closed read on task changes.
- [ ] In `apps/web/test/agent-tree-refresh.test.tsx` and the map tests cover close, identity
  change, partial logs, progress and nested waits. Assert zero map reads and entries across
  prefetch, mount and pasted hashes for every denied case, including seeded cache. Run both suites.

### Task 3. Share rows and navigate (web owner, normal risk)

- [ ] Add failing map tests for the four states, a completed task, an unlisted descendant,
  refresh without duplication and opening both levels by id. Assert no early output read.
- [ ] In Web `RightArea.tsx` filter enabled background rows to null subagentId and map with
  `BackgroundSection.tsx`'s taskItem. Pass the result as `AgentMapBackground[]` to Web
  `AgentMap.tsx` and its length as taskCount through Web `ConversationView.tsx`'s RightAreaSlot
  to AgentsChip. Keep zero agent defaults and the full panel list. Reuse the transcript's
  `onNavigate({ kind: "background", taskId })` for both levels. Keep child reads lazy.
- [ ] In Web `RightArea.tsx` save the underlying target on first map entry and skip changes
  to previous and fromList on every map move. Dismiss via closeMap. On direct task selection
  discard the snapshot and use normal task navigation with no inherited list origin.
  In right-area tests open finished list → task → map, dismiss and click Back to verify
  the list returns. Repeat through summary and transcript. Test direct selection separately.
- [ ] Run `pnpm exec vitest run apps/web/test/{agent-map,right-area,subagents}.test.tsx`.
  Verify stale id, no access, last lines and unchanged stop availability. Include a child
  whose output comes from the server's event response with no root last-lines event.

### Task 4. Accept the integrated UI (coordinator, normal risk)

- [ ] Mirror reference ids in `apps/web/src/dev/catalog/{conversation-page-blocks,routes}.tsx`.
  Extend `apps/web/visual/conversation.interaction.spec.ts` for both locales at 390/768/1280,
  long labels, first paint without JS, no overflow, keyboard return, usable menus and send.
  At 1280 verify finished-list Back after dismissing a tasks-only map. At sheet widths verify
  task selection focuses the destination sheet even after dialog close autofocus runs.
  Run the interaction cases and agent-map and background-task e2e suites.
- [ ] Use reference-update, then Linux Playwright compare for agents-chip and agent-map in both
  themes. Obtain blind review, resolve severe and moderate differences and record minor ones.
  Verify existing ACCEPTED coverage and fidelity. Use visual-update on the integrated PR branch
  and confirm image diffs. Include a patch changeset for `@capybara-hq/capybara`.
- [ ] Run `pnpm check:web-ui`, `pnpm check:i18n` and `pnpm verify --fast` before push.

## AGENTS.md rules touched

Keep styles and responsive logic in design, strings localized and reads on existing queries.
Preserve owner checks and mutation boundaries. Use observable waits and workflow-only images.
No server changes, additional permissions or new dependencies.
