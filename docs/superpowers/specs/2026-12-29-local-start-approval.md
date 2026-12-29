# Waiting for local service approval on first send

Part of #2410. The coordinator's decision is to distinguish waiting at source.
Keep the [title policy](2026-12-28-local-title-fallback.md) unchanged.

## The failure

A first send after a service file change can create an owner review and
its expiry job. Host ensure then reports `host_consent_missing`. The local
target writes a failed turn before the user decides. Delivery correctly
keeps the cursor at zero and can replay after approval. The Web can hide
the old failure after recovery, but the failure has already invalidated
the first exchange. A fresh start with the same tool produces a title.

## Source of truth

Distinguish the result of committing a conversation-bound review in
HostIntents from a general missing grant. Only the interactive first start
of the official local service for the acting owner can take this path.
Require the exact organization, owner, personal device, conversation,
first message and service binding, with the current machine, epoch, file
digest and permission revisions checked by the existing start protocol.
A generic setup request, stale plan, disabled ceiling, refusal from a
device, timeout or failed commit cannot signal that a review was created.

Carry this fact on the kernel-to-target ensure error as an optional
`startReviewRequested: true` on `DeviceAccessError` with code
`host_consent_missing`. Keep it separate from device refusal reasons.
The flag records creation, even if the owner decides before the error
arrives. It carries no grant, token, file data or decision ID. Validate
the operation, direction and code in isolation. Do not forward the flag
from a provider. Older producers omit it and older targets still see the
same error code.

On that exact first-start result the local target returns without
calling the daemon, marking the conversation started, or appending any
event. All other errors retain their existing handling. The kernel
continues to settle delivery from durable receipts alone. No target
return, exception or flag can advance the cursor or authorize replay.

## Owner experience

Project an optional waiting indication on the authorized conversation
read. Derive it from the current live, open, undecided start record and
the exact first input at cursor zero, with matching owner and device,
no message claim, and no stop, archive or terminal. Require current
access and binding. Resolve ambiguous or superseded records conservatively.
Never infer waiting from the cursor, a timer, an error string or the
absence of a process. Expose only the indication and the already
authorized device destination. Never expose decision contents to viewers.

Show one localized waiting message and the existing device details link
in the thread. Approval stays on device details. Preserve the draft and
original input. No resend, new approval control, homepage prompt or
automatic device probe. Use the existing pending approval category where
the sidebar can prove the same state. Preserve the historical failure
and recovery rendering for old events, avoiding duplicate notices.

Publish conversation invalidation on committed transitions. Re-read on
return, refresh and reconnect. Bound display by the server's remaining
validity and re-read the platform at expiry. A missed hint must not leave
an actionable stale prompt. Approval removes the prompt even while the
service is restarting. Denial, expiry or invalidation must converge on
the existing safe non-delivery outcome with an actionable explanation.
Stop and archive must prevent a later decision from restarting the turn.

## Settlement

Keep the existing expiry job, decision replay, claim checks, ordering
and admission checks. A pending receipt leaves delivery at zero. An
approval racing the original return leaves the approved replay owed.
Only accepted delivery may proceed to normal success. Denial and expiry
must settle once even when the original invocation returns late.

A wait contributes no model input or terminal. An eligible first exchange
can therefore complete normally after approval. Require all existing
first-reply evidence, configured title purpose and manual rename guards.
Never restore an invalidated candidate, reclassify an appended failure,
send an excerpt on pending or denial, or backfill history.

## AGENTS.md rules touched

- Keep decision writes and owed work transactional and organization scoped.
  Use existing durable jobs and locks across replicas.
- Device consent remains personal, interactive and bound to reviewed files.
- Update the SDK report and changeset. Keep isolation codecs strict.
- Preserve the append-only conversation log and existing title eligibility.
- Use design primitives, query invalidation and English and Chinese UI text.
- A format replaced before 0.1.0 gets no reader, job, CLI or upgrade note.
