# Command output in the conversation timeline

Stage 08 C7 follow-up to [Capybara Design](2026-12-25-capybara-design-upgrade-design.md).

## Observation and decision

In an isolated installation of the rc.282 tree, a foreground Bash call printing the
integers 1 through 100 showed only one number before the fold on first device use.
The startup notice and separator took the other two lines. The footer and the body
both reported exit code zero. The fold hid 97 lines on first use and 95 on reuse.

The maintainer chose to separate the device notice and keep the exit code in the
footer. In this example the collapsed preview shows 1, 2, 3 and 98, 99, 100, with
94 lines hidden. Opening the fold shows all 100 lines. A short result follows the
same rule without introducing a fold. The notice remains readable above the output,
including the shared working directory. The footer retains the existing duration,
exit code (including zero), and copy action.

## Display contract

The coordinator chooses optional, display-only boundaries in the existing built-in
command view. No extra copy of command text crosses the wire. The field
`preview?: { start: number, end: number }` identifies the half-open range of formatted
command output in the exact persisted `tool_result.content`, in JavaScript UTF-16
code units before any newline normalization. All offsets are nonnegative safe
integers. Only the built-in foreground Bash formatter knows where the parts begin.
It records their lengths during assembly. The prefix, when present, is the complete
notice followed by its existing two-newline delimiter. The suffix is exactly the
formatter's separator and numeric exit marker. Both delimiters are outside the range.
The range includes all formatted stdout and stderr, including the stderr label.
A literal marker or device notice printed by the command stays in that range.

Emit the field only for complete, nonempty, unmodified results with a numeric exit
code and no additional notes. Apply this to normal completion and recovery. Omit
it for partial or archived output, timeout, truncation, additional warnings, denial
hints, budgets, held or transformed results, or any uncertainty about the final
string. Verify equality with the assembled string at the event boundary or drop
the field. Do not derive boundaries by searching the text. Subsequent changes to
content must invalidate the metadata. No extension may supply these offsets.

The client also rejects invalid bounds, mismatched framing, split surrogate pairs,
inconsistent exit codes, unsupported states and partial results. On absent or
invalid metadata it renders the existing unabridged presentation. The metadata
does not authorize hiding arbitrary text. The entire prefix remains visible as
plain text, and only the exact generated exit marker is represented by the footer.
Keep the original content as the source for copy, archives, downloads, log export,
replay and other consumers. Do not modify stored events or reformat the result
sent to the model. A client that does not know the field can ignore it.

## Interaction

Use existing design typography and spacing. Keep the notice adjacent to the output
and allow wrapping without horizontal page overflow. Use the current folding rule
on the range alone. Through seven lines show everything. From eight lines show
three at each end and count only the hidden lines. No guessed counts during streaming.
Do not duplicate the notice for assistive technology. Preserve expansion, focus,
scrolling, selection, retry and the partial-copy warning.

## AGENTS.md rules touched

- The conversation event log is the source of truth. No model-visible input,
  provider request, approval logic, command execution or permission changes.
- The kernel owns event validation. The web reads the HTTP event shape only.
  No plugin SDK dependency, database migration or new endpoint.
- The design package owns rendering. No page CSS or size-class branches.
  Localize any new UI labels in English and Chinese. Never render result HTML.
- Independently review the wire shape before consumer work and verify replay and
  visual behavior before delivery.
- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
