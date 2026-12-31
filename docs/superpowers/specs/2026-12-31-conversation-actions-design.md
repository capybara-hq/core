# Connector discovery and actionable conversation entries

## Discovery

Both + and @ list active connectors of available kinds in the current org, subject to
the agent's exclusions. Personal credentials and the absence of a first tool snapshot
must not prevent discovery. Offer personal connection or setup guidance before the first
tool is available. Only insert a usable mention. Keep resource browsing conditional on
the resource tool. The kernel rechecks every mention on send. Discovery never grants tools.

## Conversation entries

Inputs and triggers, process steps, actions, notices, child agents, background tasks,
deliverables and replies have distinct presentation needs. Keep narration and tool history
in the process block. Preserve existing reply, file, task and notification presentation.
An action stays reachable outside collapsed history while actionable, even on a finished,
failed or stopped run. A call result or a later wait does not prove a person acted.

- Approvals and questions settle on their decision or answer.
- A missing personal connection does not pause execution. Keep the latest request per
  connector accessible, including from a child transcript. Use the viewer's credential
  state and allow dismissal. Do not replay a previous tool call automatically.
- Reading background output can reveal a login code. Successful output retrieval proves
  nothing about login. Do not label such a code used or expired from the reader result.
- Keep handoffs, reveals and plugin outputs independently accessible. Preserve the existing
  controls and reading order across compact, medium and expanded layouts.

## AGENTS.md rules touched

Use org-scoped reads, preserve tool policy and message validation, and keep the conversation
log authoritative. Use design primitives, English and Chinese messages, and query helpers.
No new routes, grants, model-visible input or SDK changes.

- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
