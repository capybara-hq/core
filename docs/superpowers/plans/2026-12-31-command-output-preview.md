# Command output preview delivery

[Design and acceptance criteria](../specs/2026-12-31-command-output-preview.md).
The maintainer selected a separate notice and a single footer exit code.
The design coordinator owns integration, independent review and delivery.
Use a dedicated worktree for each task. Land these docs first.

## 1. Wire contract

**Kernel contract owner, high risk.** Extend only the command branch of
`ToolViewSchema` in `packages/kernel/src/conversations/events.ts` and its web
mirror in `apps/web/src/lib/conversations/tools.ts`. Use the optional
`preview` range in the design. Add contract cases in `packages/kernel/test/tools/view.test.ts` and the
timeline suites for legacy data, accepted ranges and rejected malformed
numbers. Check consumers for strict object parsing. No producer yet.
Obtain independent contract review before starting the next tasks.

## 2. Produce and retain boundaries

**Kernel tools owner, high risk.** Under `packages/kernel/src/tools`, share
formatting between `builtins/sandbox/bash.ts` and `builtins/sandbox/bash/format.ts`.
Account for `builtins/sandbox/common/timing.ts` notice separators and the generated exit suffix
at construction time. Trace both the live and recovered result through
`pipeline/{finalize-call,presentation,recovery}.ts`. Use the existing built-in
view gate. Drop the range if any transformation, spill, hold for review or
extra note could change its meaning. Keep text assembly byte-identical.
Review separately from rendering.

In `packages/kernel/test/tools/sandbox/sandbox-helpers.test.ts` and related
pipeline tests assert unchanged text and exact range slices with notices,
multiple notices, stderr, LF and CRLF, Unicode, exit zero and nonzero, blank
output, output resembling metadata, and recovery. Check omission for every
fallback in the design. Verify replay using the existing reconstruction and
zero-drift cases before and after. A difference in model input blocks delivery.

## 3. Present the result

**Design owner, normal risk.** In `packages/design/src/conversation/tool-row/`
use `types.ts` and `detail.tsx` to accept an optional validated presentation.
Render the notice as text and fold only the output body. Leave original output
intact. Cover 7, 8 and 100 lines, literal exit-like content, keyboard expansion,
copy and partial output in `packages/design/test/tool-detail-viewport.test.tsx`
and the tool-row suite. Update the corresponding section of `docs/design/spec.md`.

**Web owner, normal risk, after design.** In `apps/web/src/lib/timeline/fold-tools.ts`
validate the range against the final content and structured exit code before
passing the display fields. Verify that `components/conversation/thread/ToolStep.tsx`
continues copying the original. Add `apps/web/test/timeline.test.ts` and
`apps/web/e2e/chat.spec.ts` cases for a literal marker in stdout, malformed
boundaries, archive retry and actual first-use and repeat Bash results. Verify
that missing metadata retains the existing display with no line loss.

## 4. Acceptance and release

Integrate the reviewed tasks in order, with a changeset for each affected
published package. Run targeted tests, fast verification and applicable CI.
Exercise the installed production build with isolated data in Chromium and
WebKit at 320, 390 and 1440 px, light and dark, touch and keyboard. Compare
copied text with the raw event through an isolated clipboard. Check the first
visible line, focus on expand and collapse, and complete retrieval after a
simulated first archive failure. Record WebKit button navigation settings
alongside a native button control. Obtain final visual approval including any
workflow-generated baseline changes. Merge on required green checks, coordinate
the version window, then record release and host verification separately.
