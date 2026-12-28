# Last completed context window for local conversations

Part of #2410. Show how much of a local model's context the last completed
response used. Reuse the Composer context ring and its numeric detail. This
reading does not grant access, estimate account balance, count billed tokens,
predict the next turn or describe the process's current state.

## Evidence

With the Linux ARM64 Codex 0.180.0-alpha.5.1 app server and a loopback Responses
fixture in a network-isolated container, the second completed turn reported
310 last tokens, 520 cumulative and a 9500 effective window despite 10000 in
configuration. Notifications carried both threadId and turnId. A steer can
produce multiple model requests in the same turn. An active goal can start a
new turn without a new turn/start. A process ID alone cannot identify a sample.
This was a protocol check with synthetic usage and no tools. Keep Mac and
authenticated provider verification separate. No other driver inherits that
interpretation.

## Event contract

Extend the existing external_turn ended payload with an optional contextWindow
containing exactly two numbers, used and total, in tokens. The event remains a
single terminal record. No new event type, request, liveness report, table,
timestamp, command, provider identifier or model-visible content is needed.

- Require both existing binding fields treeId and turnId. turnId is the admitted
  external_user_message.messageId, never a client retry key or provider turn ID.
  Preserve existing validation of the event itself. Failed or unbound turns
  cannot carry the reading. SDK types should make misuse hard without requiring
  old callers to add IDs on terminals without readings.
- Accept only safe integer counts, used at least zero, total strictly positive.
  Unknown units or missing capacity mean no reading. Never clamp or invent counts.
  A count above capacity can be accurate. The existing graphic saturates at
  100 percent while details retain the reported numbers.
- Treat optional metadata as dispensable. Omit an invalid pair in full without
  losing a valid terminal, including when decoding persisted history. Rebuild
  from own numeric fields only. Drop unrelated nested keys. Existing envelope
  size, credential and prohibited authority checks still apply. Never coerce
  strings. Missing is distinct from a confirmed zero.
- The SDK parser, explicit kernel projection and stored event decoder must agree.
  Keep deduplication, event budget, request closure, mode authority and turn
  settlement unchanged. This is a target-reported historical measurement with
  exactly the provenance of its terminal event. It cannot establish admission,
  unlock a control, prove current process state or modify a spending limit.
  Preserve owner and organization boundaries of the existing conversation.
- A new producer only emits after compatible SDK and host readers are deployed.
  Absence on old events has no migration or fallback. No extra usage queries,
  device wakeups, logging of provider payloads or reads of local transcripts.

## Web selection

Use the owner view of a local-agents external conversation only. Read the same
ordered, committed events as the timeline. Accept a measurement only when the
latest input and its matching successful terminal are present in the current
contiguous tail. Require a nonempty tree ID and exact turn ID. Use the latest
input's server message ID. A later completion for an older input cannot replace
it. Steering may settle several distinct admitted inputs for one provider turn.
Ignore terminals positively attributed to earlier inputs. An unattributed terminal,
a failure, conflicting duplicate, missing pair on the applicable terminal, a gap,
a new input, a different conversation or missing ownership suppresses the ring.
Never scan back to an older measurement to fill an unknown value. Ignore identical
replays. A later input arriving before its terminal clears the previous reading.
When the input is outside the loaded tail, withhold the reading until it is loaded.
Do not fetch additional pages solely for the meter.

Hide during pending send, loading, running and waiting. An ended process can
leave a last completed reading in history. Show it only with unambiguous last
response semantics. Never present this as live telemetry. Recheck the current
view after reconnect, archive and mode changes. Do not transfer cached state
between users, conversations or targets. Do not infer new capacity from current
model settings. Keep the native usage path unchanged.

Pass the pair to ComposerUsage.context. Do not attach onCompact, a cloud
compaction threshold, a guessed token total or a synthetic account window.
Use the existing keyboard, touch and hover interactions. Confirm the placement
and last-response wording with the owner at all three sizes in both themes
before shipping the Web consumer. Coordinate changes to shared components
with the visual line. Verify #2663 separately from this feature.

## Producer obligations

For Codex, retain only the latest valid thread/tokenUsage/updated for the
same process launch, thread and acknowledged provider turn. Extract
tokenUsage.last.totalTokens and tokenUsage.modelContextWindow. Do not sum
observations. A malformed newer matching sample or compaction invalidates
the previous one until fresh evidence arrives. Ignore unrelated, unbound,
pre-acknowledgement or late events. Carry the pair on confirmed successful
completion only, including corresponding admitted steers when applicable.
Discard it on cancellation, stop, errors, exit, session replacement, mismatch
or a new turn. A stale callback cannot revive it. Do not record unsolicited
autonomous work as another user turn. Do not persist partial measurements
in session metadata. Bound the report within the existing frame and journal.

Verify Claude Code, Antigravity, Copilot, Kimi and Qwen separately. Require
a measured per-context token count and capacity for the same unit and scope.
Provider plan limits, cached tokens alone, aggregate totals and approximate
character counts cannot supply the pair. Include unsupported reasons and
reference evidence in the capability matrix. Access to another model is never
needed for this feature.

## AGENTS.md rules touched

- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
- Keep the append-only event log, organization scope and existing transaction.
  The field is display-only and supplies no model input or authority.
- Update the public SDK report and changesets. Keep the Web contract in parity
  without importing the SDK. Localize all new UI text in English and Chinese.
- Use the existing design component and no page styles. No new capabilities,
  approval paths, billing changes, migrations or API routes.
