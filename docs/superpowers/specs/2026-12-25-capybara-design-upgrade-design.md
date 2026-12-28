# Capybara Design · Quiet Intelligence

Stage 08 design proposal, 2026-12-25. Based on core 90e85dcbf and official plugins 40550df0.
The existing [design specification](../../design/spec.md) governs production until each delivery
updates its corresponding rules. This proposal records the decisions from stages 01–07. Prototype
screenshots are evidence of intent only. Production acceptance requires the checks below.

## Outcome and boundaries

A person can move from a new conversation through an approval and a file preview to a plugin
settings page without relearning controls, density or feedback. Keep the existing component
families, typography, focus treatment and templates. Change the surfaces, optical alignment and
composition where the working examples exposed problems. Core and plugin authors get the same
rules and examples. Exclude native app design, seasonal themes, the local agent management
redesign, new execution capabilities and changes to the event log.

| Principle | Observable decision |
| --- | --- |
| Calm density | Keep 28 px tool rows, compact controls and the 720 px reading measure. Group related facts before adding space. |
| Tonal depth | Separate shell, workspace, inset and raised surfaces by value. Use one boundary per group. |
| Optical precision | Align the first visible glyph, icon centre and text baseline. Test mixed scripts, long names, shortcut glyphs and copy icons together. |
| Progressive clarity | Show the result, summarize work, expose evidence on demand and reserve prominent actions for decisions. |
| Meaningful motion | Feedback follows state. Opening a menu leaves its trigger still. Reduced motion removes movement and preserves feedback. |
| Quiet character | Reserve the lake and mascot for the start of a conversation and the mascot for generic empty states. A working thread has neither decoration. |

## A. Semantic surfaces and controls

Preserve the original light appearance. Use the slightly warm third dark sample (v22.1, carried
into v28.2). Earlier Porcelain and cool Ink trials are superseded. Map these reference values
through [token source](../../design/tokens.json). Roles below describe intent, not new public keys.

| Surface or role | Light | Dark |
| --- | --- | --- |
| Shell / workspace | #EDECE7 / #FDFDFC | #10100F / #161615 |
| Panel / secondary panel | #F9F8F5 / retain existing secondary | #1E1E1C / #1B1B19 |
| Field / raised menu or dialog | #FFFFFF / #FFFFFF | #252523 / #252523 |
| Primary / muted text | #1A1A18 / #5E5E5A | #F5F5F2 / #BEBEBA |
| Accent | #CC4609 | #F38545 |
| Faint text / line / soft or card line | retain current | #A6A6A1 / #FFFFFF1A / #FFFFFF10 |
| Strong line / hover / selection | retain current | #FFFFFF38 / #FFFFFF0E / #FFFFFF14 |

Composite translucent layers against their real parent before measuring. Require 4.5:1 for normal
text, 3:1 for large text and necessary non-text boundaries and indicators. Light accent text on the
light panel falls below 4.5:1. Use primary ink with an accent marker there. Use dark ink on bright
solid orange in dark mode. Keep brand overrides and forced colors usable. Pair selection with a
check, weight or shape and accessible state. A subtle decorative hairline cannot carry state alone.

- Keep the 24/28/32 px visual families and their approximately 5/6/7 px corners. Match a select
  and its adjacent icon button. Retain the soft 3 px focus halo and visible keyboard outline.
  Preserve touch hit areas independently from visual size. Never overlap adjacent targets.
- Reuse the custom select, menu, dialog and input primitives. White light dialogs have compact
  insets, about 8 px corners, restrained edge and shadow. Separate quotations by inset tone. Avoid
  stacking heavy lines. Grouped search supports arrows, Enter, Escape, focus return and clear
  disabled reasons. Busy actions retain width and reject repeated activation.
- Default empty states use the existing capybara. Search misses, errors and permission limits use
  meaningful icons, a specific recovery action where available and no invented data.

## B. Shell, templates and collections

Retain the 256 px desktop rail, roughly 8 px outside the rounded work surface and the current
centred 1120 px standard page constraint. Full width means both edges of the available content
within that constraint. Preserve macOS and Windows drag space, window buttons, intermediate
search band and native insets through the shell environment. A narrow browser alone never
activates desktop chrome. Web and plugin WebViews reflow from the same templates. Keep touch
targets, safe areas, visible dismiss controls and keyboard clearance. Suppress sticky touch hover.

Browser management access follows the signed-in role at every width, including setup steps,
sidebar destinations, keyboard commands and inline actions. Test the same routes with coarse
and fine pointers. Reflow the shared controls when space runs out and use a sheet when an
anchored popup cannot fit. Keep the existing handoff scoped to the native mobile touch shell
(§6.57 and §6.72 of the design spec). No changes to route authorization or prefetch scope.

- Keep title, identity, scope, state and primary action together. Put secondary navigation above
  tab-specific help. Clamp long identity summaries to one desktop line or two narrow lines with
  keyboard-accessible full disclosure. Preserve the action even with unbroken names.
- Count visible sibling form sections per active panel. One or two stack across the available
  width. Three or more use a 240 px heading column only at viewport ≥841 px and body ≥792 px.
  Settings stay stacked. Use one 24 px sibling gap, 4 px from title to description and 12 px from
  heading to stacked card. Avoid compounding stack and child margins. Shorten device guidance
  to the current decision with secondary help on demand.
- Place the table, filter actions and footer in one toned card. Match the v35.1 optical footer
  (about 9 px vertical and 12 px horizontal with 24 px controls). Avoid a second bottom inset.
  Keep the 36 px action slot stable when replacing a 28 px toolbar with bulk actions. Leave 4 px
  above and below. Pinned cells and the row share the same hover origin and 120 ms transition.
- Preserve filter, sort and page in navigation for paged lists. Reset invalid pages when filters
  change. Keep paging reachable at 320 px. Hide redundant paging only when all results fit and
  no useful page-size choice remains. Preserve cursor-based audit load-more semantics. Retain
  row identity, state and actions when collapsing secondary columns. Never rely on hover alone.

## C. Shared conversation experience

### One controlled composer

The Web composition point is apps/web/src/components/conversation/ComposerBar.tsx. NewConversation
and ConversationView bind the same design ComposerBox in packages/design/src/conversation/composer.tsx.
Keep composer-options, composer-menu, composer-place and mode-menu responsible for presentation.
The visual line owns both the design controls and the Web adapter for
[#2410](https://github.com/capybara-hq/core/issues/2410). The local agents line supplies device
data and execution semantics. Plugins supply choices through their target declarations. They
cannot replace the toolbar, mount controls or issue their own policy decisions.

The supporting tray carries the device and project, with agent selection above a new draft only.
Align strip hover bounds with the editor inset. Use small vertical and slightly larger horizontal
file chip padding. Keep attachment access, provider icon and model with optional effort on the
leading side, usage, mode and send/stop on the trailing side. Collapse effort into model details
first, then shorten labels and expose displaced choices through the same accessible options panel.
Keep usage when present and send/stop reachable. Never hide an outstanding approval or warning.

The plus trigger opens a picker with purpose-built skill, connector, reference and upload panels.
Keep one agent selector. Align panel tops when space permits, clamp to the visible bottom edge
and reflow in place on narrow screens. Use real connector/provider icons or the existing semantic
fallback. Preserve inline token order after send and distinguish a reference from an upload by
icon and label. Keep drafts through IME composition, multiline growth and failed sends.

### Host contract and safety

| Input | Host responsibility | View behavior |
| --- | --- | --- |
| scopeKey | Bind org, target, device and draft or conversation identity. Invalidate old requests on change. | Close stale menus and confirmations. Never reuse another device's selections. |
| model, effort, mode | Each optional selector supplies selectedId, localized options with opaque id, label, optional disabledReason and hints, plus async onSelect(id). | Hide absent selectors. Show a locked value with its reason when known. Commit only authoritative state. |
| policy | For local modes pass through tier, requiresOwnerReview, canSwitch and restarts. | Show a localized tier on every projected option and explain restricted choices. |
| context | Use existing cloud percentage and over-limit flags, or valid used ≥0 and total >0. Supply compaction only when callable. | Hover or focus shows summary. Activation opens details and the optional action. Preserve over-limit information. |
| accountWindows | Independent optional list of id, label, remainingRatio in [0,1] and optional resetsAt with zone. | Show remaining quota and localized reset time separately. Zero is depleted. Omit missing or invalid data and omit the trigger if both sources are absent. |

Resolve GET /api/v1/orgs/:orgId/conversation-targets against exactly the chosen target and device.
Use models and modes with localized labels, efforts as opaque strings with localized display names,
and valid device defaults for new drafts only. Preserve unknown effort IDs as display fallback.
Existing sessions reflect the recorded model and supported switches. Never simulate a live model
change. Keep ContextMeter and ContextSection usable without account windows. No quota endpoint
is assumed.

Map read-only, ask, edits, auto and full to Read only, Ask, Can edit, Automatic and Full access
in each locale. Follow the [kernel projection](https://github.com/capybara-hq/core/pull/2414).
For an existing local session, missing or incomplete policy or canSwitch=false prevents a switch.
Do not infer a tier from the mode name. Keep initial launch review separate from switchability.
Before calling a switch, explain a restart when restarts=true and require explicit confirmation.
Independently require the existing owner review when requested. Satisfy both when both apply.
Use the current mode revision and server checks. Disable repeats while pending. An applied result
refreshes authoritative state. Cancellation leaves the choice untouched. Failure shows a recovery
message and retains the previous value. Block switches while restarting or missing a valid revision.
Refresh conflicts without automatic retry. Discard late results from
a different scope. No terminal or scratchpad.

### Reading and acting

- New conversations alone show the approved pixel lake with Afterglow or Amber Moon and the
  orange-topped mascot. Remove the scene on entry to the thread. Keep a single 720 px alignment
  axis for history and editor as the right file workspace opens, resizes or closes. Narrow detail
  views have a visible return path and restore scroll and focus.
- Keep grouped tool icons and the current live row limit. Show the first N steps and an accessible
  remaining count. Stream only received output. For complete text longer than seven lines, show
  three head and three tail lines with an accurate expandable omission count. Preserve archive
  retrieval and distinguish unavailable data from collapsed content. Keep the same summary open
  and closed. Expose metadata expansion only for useful extra facts.
- Render persisted system events as labelled separators. Keep transient connectivity and retry
  feedback local to the pending operation. Reconcile by clientMessageId before a resend. Preserve
  approval scope, evidence, decision and audit outcome. Never repeat side effects on reconnect.
  Expose reply time and copy on hover, focus and touch without reflow. Open file actions only
  for actual file references. Keep code, tables and long Markdown scrollable inside their bounds.

## D. Application and plugin adoption

Use the same templates for agent, device and plugin details. Show component purpose, scope,
readiness and next action together. Separate organization settings from package metadata. Test
multiple components and long descriptions in addition to the single Lark sample. Consolidate
repeated permission explanations while retaining impact and confirmation. Preserve read and
prefetch restrictions in both member and administrative routes.

Official collaboration keeps a project card index and per-project items. Persist the item page
in the URL across reload and history. Memory legend and actions float within the visualization
without changing its height or obscuring the selected item. Supply documented examples through
the design catalog and forwarded plugin components. No plugin-specific CSS in host pages.

## Delivery and acceptance

Ship in [A foundations](../plans/2026-12-25-capybara-design-foundations.md),
[B workspace](../plans/2026-12-25-capybara-design-workspace.md),
[C conversation](../plans/2026-12-25-capybara-design-conversation.md) and
[D adoption](../plans/2026-12-25-capybara-design-adoption.md) order. These are implementation
batches within stage 08. Reconcile paths against main before each batch. Record evidence per
route, theme, size, locale, role and interaction in its PR. Keep open gaps explicit.

| Gate | Required evidence |
| --- | --- |
| Geometry | Both themes at 320, 390, 768, 840, 841, 1024, 1440 and 1920 CSS px on representative templates. Exercise 791/792 body widths and zoom to 200%. No unintended page overflow, clipped focus or drifting content axis. |
| Interaction | English and Chinese, mouse, keyboard, coarse pointer, reduced motion, real soft keyboard and desktop shell resize. Verify focus restoration, Escape, accessible names, busy and failure recovery. |
| Data | Empty, single, dense, long and partial data. Test role restrictions, reconnect, slow responses and target changes. Check actual requests as well as visible controls. |
| Coverage | Inventory routes and plugin entry points. Tie each to a tested template and check unique states separately. Record build and fixture provenance. Prototype captures cannot satisfy production gates. |

## AGENTS.md rules touched

- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
- Keep layout, styling, responsive branches and overlays in design primitives, templates and shell.
  Read shell capabilities only through window.capybaraShell. Preserve shell-owned confirmation.
- Use one section kind per panel, URL paging, defineQuery and useAppMutation. Localize UI in both
  languages. Keep plugin management and prefetch gated by role and deployment scope.
- Keep plugin-client independent of design imports. Forward through the host and regenerate
  public reports with the required changesets when public APIs change.
- Preserve append-only conversation history, owner review and server authority. Generate visual
  baselines and reference images only through their respective workflows.
