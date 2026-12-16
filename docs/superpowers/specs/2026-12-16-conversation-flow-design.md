# Reading a running conversation

People following long answers need the prompt, recent work and the result of a command in view.
The internal conversation should make it clear when an interjection enters a recorded model request.
Keep the existing Capybara tokens, type scale, locale, copy affordances and mobile layout.

## Prompt in context

Once the newest logged human bubble has scrolled entirely above the center viewport, show a quiet
single-line summary just below its header, aligned with the message column. Truncate visually.
Use only displayable user content, a visible skill label or attachment name. Keep the source intact.
The summary has no controls, focus, duplicate announcements or layout height. Hide it if it would
cover focused content. Scrolling up to the original, a newer message anywhere below, a conversation
change, loading, or missing geometry removes it. Never force the scroll position or displace
history measurement. Exclude optimistic entries, agent dispatches, nested transcripts and external
sessions. Recheck when layout, viewport or item changes. Dispose observers and pending frames.

## Interjections

Retain the existing order and optimistic reconciliation by client message id. A logged interjection
during a run has a dashed outline and a textual pending cue. Switch to an equally wide visible solid
outline only on a subsequent recorded model request whose absorbedUpToSeq covers it. This records
request inclusion. It gives no guarantee of provider success. Resolve prefixes in order, including
across run changes. Keep delivery separate from the movable pending suffix. A stopped or failed run
must not imply success or promise a retry. Keep a specific skill wait reason and handle attachments
without body text. Preserve ordinary messages and the separate editable queue. Partial histories
must avoid invented states. Replay and live updates use the same mapping.

## Recent work

Keep four latest rail items per open block and the existing outer defaults. Count grouped parallel
calls once. Preserve section boundaries, errors, planning, pending actions and full summaries.
A quiet count above the list reveals older steps. The same keyboard-accessible button hides them
again, retaining focus and the choice across updates. Keep the vertical guide thin, align marks
with the first text line, separate steps more than a title and its detail and use soft dividers
between input and output. Allow long values to wrap without pushing actions off screen.

## Tool previews

Keep commands and simple supplied outputs visible together for recent standalone calls on an
open rail. Retain a reader's explicit detail choice through completion. Do not expand every
parallel call or change the structure of diffs, images, approvals, facts, errors or subagents.
For complete long commands show the first three logical lines. For complete multiline plain
output over eight lines show three leading and five trailing lines with a localized count in
the gap. Normalize CRLF for counting and discount a terminal newline. Do not alter copy data.
Use a height-limited viewport and localized disclosure when only visual overflow is known.
Never imply an exact count or final tail for partial data. Keep live following and pause on
manual scroll. Avoid jumping a reader back on completion. Keep independent toggles, labels,
focus and full available text on expansion. Do not add an editor action.

## AGENTS.md rules touched

Styles and responsive behavior live in packages/design. Use design tokens, English and Chinese
copy and existing query data. No model input, server state, new requests or authority changes.
Update reference sources alongside affected examples. Only repository workflows render tracked
reference images and visual baselines. Cover keyboard, touch, dark and light, narrow and wide.

- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
