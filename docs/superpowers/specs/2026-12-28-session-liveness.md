# Evidence for local session state

Refs #2410. This refines the [location sidebar](2026-12-27-location-sidebar.md) and
[status plan](../plans/2026-12-27-conversation-status.md). The coordinator chose the
evidence rules below. They affect display only. No new permission, service start, tool
invocation or transfer of conversation content is involved.

## What the owner sees

Keep activity, process state, pending decisions and unread output independent. Show the
approved active turn mark for actual work. A native run can be active without a local
process. A local turn sent for dispatch is not proof of execution. A live, idle local session
gets the hollow dot. A confirmed end gets the power symbol, with a short accessible explanation
of what the next message can do. Show neither local mark when evidence is insufficient.
Keep outstanding decisions visible even if a connection drops. A waiting turn alone says
nothing about whether the viewer needs to act.

The list, hover, focus, navigation and refresh read shared state only. They never ask a
machine to scan, wake, start, resume or authorize anything. Updates come from the already
running service and existing account invalidations. A passive display cannot change a
mode, select a different directory, grant access or enqueue a message.

## Sources and failure modes

- In local-agents, daemon/sessions/dispatch.ts can report running before driver startup.
  sessions/lifecycle.ts can report idle after an interrupted turn. Neither tells us that
  a process is ready. A successful reply, installed tool, online device, receipt of a
  service event or persisted driver ID is insufficient too.
- daemon/trees.ts confirms a tree end after fencing and cleanup. Preserve the durable
  terminal receipt, including exact stop acknowledgement semantics. Only project a stop
  from the latest admitted tree. Do not infer a stop from a lease timeout.
- A launch tree can survive a socket change. The device supervisor's dispatch generation
  identifies a connection. A placement can outlive a process. A delayed event replayed
  on a new socket may describe the old connection. The plugin mirror's local event
  deduplication cannot prove freshness at the kernel.

## Contract and ordering

Keep the following evidence internal to the authenticated transport and storage. Never
send process IDs, paths, driver session keys, socket identities or raw reports to Web.
Bind each observation to the effective org, owner, device, enrollment, service revision,
service incarnation, placement, conversation and admitted launch tree. Derive trusted
identity from the delivery and admission records. Require an exact binding, with current
grant and owner visibility, both when accepting and when projecting. A tree UUID identifies
one launch. Do not sort UUIDs or accept a reporter's choice of the latest tree.

1. Track the latest admitted launch independently of earlier stop receipts. A new launch
   starts unknown. Reject observations before its admission is confirmed. A late end for
   a previous launch may settle its own cleanup but must never affect the new display.
   Keep a terminal tombstone for the current launch, even after removal of live evidence.
2. A running service reports only drivers whose readiness it has observed and which it
   still owns. Send on readiness, relevant state transitions and reconnect. Renew in
   bounded batches using the existing connected service path. A renewal observes memory
   already held by the driver, without a new CLI process or a conversation turn.
3. Use a short-lived challenge issued for the current connection and service instance.
   Bind the observation at collection time. The kernel verifies that exact challenge
   against shared connection authority and limits validity to the original server-issued
   deadline. The gateway must not stamp a buffered report with a fresh challenge. Each
   challenge admits increasing report sequences only. A retransmission cannot renew the
   deadline. Incomplete batches give no negative evidence about omitted sessions.
4. Serialize state transitions against admission and terminal records across replicas.
   Current-tree death absorbs later positive reports for that tree. A disconnected or
   superseded connection invalidates positive evidence immediately on detection. On
   reconnect a surviving tree needs a fresh observation. Service replacement, archive,
   consent loss or rebind also invalidates the previous positive evidence. Restoring
   a conversation never restores a grant. Stale or missing evidence degrades to unknown.
5. Keep observations outside the model event log. Expose only a display state, bounded
   remaining freshness for positive evidence and an optional restart disposition.
   Invalidate affected lists on changes, not every renewal. Clear expired client hints
   using elapsed time, accounting for request transit. Recheck shared state on expiry,
   stream recovery and tab resume. A stale response cannot overwrite a newer state.
   Do not start a polling loop per conversation. When offline, suppress positive evidence.

## Current turn display

Amendment (2027-01-01, #2410). Interactive owner detail and list reads default to
`external_state`. The observation contract above governs sidebar process marks only.
A missing observation, an idle driver or a slow observation read never downgrades a turn.
Return `localTurn` only to override a reported running or waiting turn.

- Preserve actionable approvals and questions as waiting. On sign-out or deletion keep
  history readable and hide device actions (`localReadOnly`), even when the session is idle.
- Match the newest potentially dispatched input to its message claim on the latest
  accepted launch. An exact turn end takes precedence over subsequent cleanup. Show
  normal completion as idle, errors as failed and a stop as stopped. Exact tree death or
  stop acknowledgement also settles that matching turn. A delayed end may settle only
  its own activity. Never read a historical process grant to restore access.
- Without such proof, sign-out, deletion or a replacement enrollment means unknown.
  For the same enrollment, check the existing online lease only when the last heartbeat
  is over three minutes old. Deduplicate by device and bound the whole page outside the
  transaction. Only a definite offline result means unknown. Keep the reported state
  on a live connection, timeout, error or absent timestamp.
- Stop clocks for unknown and terminal turns. Explain uncertainty and preserve the safe
  stop action on enrolled devices. Recheck on account invalidation, changed sidebar
  results, reconnect and foreground return. Never probe the device, replay writes,
  change stored events or end the session to settle the display.

## Restart disposition

A terminal report may describe the next authorized send as an attempt to resume, requiring
a new conversation, or unknown. A failed first launch without usable session state and a
terminally dropped start take precedence over any resume hint. An interrupted stop without
confirmation remains unknown. Preserve existing stop, answer and launch checks.

Only describe an attempt if the exact driver state is durable and compatible with the bound
working directory. Claude Code can allocate an ID before a successful exchange. Codex needs
a persisted thread and a supported resume path. Antigravity, Copilot, Kimi and Qwen each
need actual advertised ACP resume or load support. Missing confirmation of persistence rules
out promising continuity. Never silently start a different history to satisfy resume.

## AGENTS.md rules touched

- Owner-only device access and scoped permissions remain authoritative. Keep secrets and
  host identifiers private. No list-driven authorization, platform operation or new grant.
- Shared authority lives in scoped PostgreSQL or Redis. Use existing transactional outbox
  rules, immutable forward migrations with forced RLS, and no replica-local authority.
- Respect SDK dependency direction. Update public reports and changesets for new contracts.
  Keep native and external replay unchanged. Use bilingual design components and reduced motion.
- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
